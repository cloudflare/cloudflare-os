import { isCuredByReplacementSession, logRpcFailure, rpcFailureDescription } from "./rpcErrors";
import { useDeferredConnectionAccept } from "./features/chat/useDeferredConnectionAccept";
import { newCapsuleGatekeeper } from "./features/chat/composer/useComposerResources";
import { ChatNotificationsMenu } from "./features/notifications/ChatNotificationsMenu";
import { unreadCountOf, useUnreadState } from "./features/notifications/UnreadStateBridge";
import { UnreadBadge } from "./features/notifications/UnreadBadge";
import { ReadTimeline } from "./features/notifications/ReadTimeline";
import { TimelineReadItem } from "./features/notifications/TimelineReadItem";
import { timelineReadRanges } from "./features/notifications/timelineReadRanges";
import {
  describeProvisionalBatch,
  makeThoughtActivityItem,
  phaseKeyForProvisional,
  ROLLUP_MIN_WORK_GROUPS,
  stepKeyForCall,
  stepKeyForGadgetUse,
  stepKeyForObservation,
  summarizeWorkItems,
  type ObservationChatMessage,
  type ProvisionalToolCallLike,
  type ToolOutputResolver,
  type WorkActivityItem,
  type WorkActivitySummary,
} from "./features/chat/activity/activityModel";
import { ThinkingDisclosure } from "./features/chat/activity/ThinkingDisclosure";
import { WorkPhaseRow } from "./features/chat/activity/WorkPhaseRow";
import { TurnRollupRow } from "./features/chat/activity/TurnRollupRow";
import { useActivityTitles } from "./features/chat/activity/useActivityTitles";
import { activityTitleKey } from "@gadgets/workshop-shared/chat-activity";
import {
  Fragment,
  createContext,
  isValidElement,
  memo,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
  useContext,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { reportIssue } from './errorReporting'
import {
  Dialog,
  DropdownMenu,
  Popover,
  Tooltip,
  useKumoToastManager,
} from "@cloudflare/kumo";

import {
  CaretLeft,
  CaretRight,
  Check,
  X,
  Pencil,
  Trash,
  DotsThreeVertical,
  LinkSimple,
  Plus,
  Swap,
  ArrowUUpLeft,
  ArrowsClockwise,
  Lightning,
  Copy,
  Clipboard as ClipboardIcon,
  WarningCircle,
  StopCircle,
  Code,
  File as FileIcon,
  PencilSimple,
  Brain,
  ShieldCheck,
  Terminal,
  Globe,
  MagnifyingGlass,
  Question,
  ArrowUpRight,
  Blueprint,
  GitBranch,
} from "@phosphor-icons/react";
import { RpcStub, RpcTarget } from "capnweb";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import styles from "./ChatInterface.module.css";
import {
  cacheModels,
  getCachedModels,
  newChatMode,
  getStoredSelectedModel,
  persistSelectedModel,
  storeChatMode,
  syncSelectedModel,
} from "./modelSelection";
import {
  Overseer,
  GatekeeperClient,
  AiChatHistoryPage,
  AiChatMetadata,
  AiChatMessage,
  ChatEmbeds,
  AiChatSubscriber,
  ActionLogEntry,
  AiChatAuthorInfo,
  CapsuleSpecifier,
  AiChatStreamEvent,
  AiToolCall,
  SlashCommandId,
  SlashCommandRequest,
  ChatCodeBase,
  ChatMessageOptions,
  WorkpieceId,
  BlueprintMerge,
  BlueprintOutput,
  MessageFormatRef,
  ChatMode,
  WorkpieceSummary,
  ChatActivitySpan,
} from "@gadgets/workshop-shared/api";
import { composeEpochChanges, type CodeChange } from "@gadgets/workshop-shared/code-change";
import type { ChatChangeRow, ChatContentReader } from "./features/code/otClient";
import { commitFileStore, type CommitFileReader } from "./features/code/commitFileStore";
import {
  useSlashCommandChoice, type OverseerSource,
} from "./components/chat/slash-command-catalog";
import GatekeeperModal from "./GatekeeperModal";
import { GatekeeperIcon } from "./components/GatekeeperIcon";
import { formatOf, FORMAT_ICONS } from "./components/format/formats";
import { FormatMiniature } from "./components/format/FormatVisuals";
import { HookToggle, hookToggleFailureToast } from "./components/HookToggle";
import { IncompleteDescriptionNotice, isDescriptionIncomplete } from "./components/IncompleteDescriptionNotice";
import { ActionFields, entryFields } from "./components/ActionFields";
import { ActionCardPreview, renderActionCardFor } from "./features/approvals/ActionCardPreview";
import DeleteConfirmationDialog from "./components/DeleteConfirmationDialog";
import AutoApproveConfirmDialog from "./components/AutoApproveConfirmDialog";
import { AlwaysApproveButton, ResolveButton } from "./components/ResolveButton";
import { RestrictedApprovalNotice } from "./components/RestrictedApprovalNotice";
import { PENDING_CHECKING_COPY, PENDING_ERROR_COPY, type ActivityView } from "./Activity";
import { WorkshopButton, WorkshopIconButton, WorkshopInput } from "./components/WorkshopControls";
import { ConnectionRequestCard } from "./features/chat/ConnectionRequestCard";
import { WebFetchRequestCard } from "./features/web-fetch/WebFetchRequestCard";
import { PendingChangesTray } from "./features/approvals/PendingChangesTray";
import { CreatedResourceCard, type CreatedResourceKind } from "./features/approvals/CreatedResourceCard";
import { StagedChangesBar } from "./features/approvals/StagedChangesBar";
import { chatsWithChanges, type ChatWithChanges } from "./features/approvals/chatsWithChanges";
import { previewKey, previewOf, type ConnectionPreview } from "./features/connection-preview/connectionPreview";
import {
  acceptThrough, canApproveAlone, chatBranchPending, chatRequestIds, pendingChangeEntries,
  pendingChangeGroups, unsavedConnections, awaitsSave, branchChatId, needsReview, retryTarget,
  OUTCOME_UNKNOWN_COPY,
  type PendingChange,
} from "./features/approvals/pendingChangeGroups";
import {
  canOfferAlwaysApprove, type AutoApprovalRules,
} from "./features/approvals/autoApprovalRules";
import type { AutoApprovalChannel } from "./features/approvals/autoApprovalChannel";
import { AgentListRow } from "./features/chat/agents/AgentListRow";
import { AgentRunsPane } from "./features/chat/agents/AgentRunsPane";
import { ChatListTabs, type ChatListTab } from "./features/chat/agents/ChatListTabs";
import {
  agentsNeedingAttention, deriveAgents, ownConversations,
} from "./features/chat/agents/agentList";
import { actionLogResumed, useActionEntries, useActions } from "./useActions";
import { useAlwaysApproveTag } from "./useAlwaysApproveTag";
import { useStandingRules } from "./features/approvals/useStandingRules";
import { useResolveAction } from "./useResolveAction";
import { safeExternalUrl } from "./utils/safeExternalUrl";
import { useAuthenticatedApi } from "./AuthContext";
import { useVendorBranding } from "./useVendorBranding";
import { useGatekeeperVendors } from "./useGatekeeperVendors";
import { useOverseerConnectWarning } from "./features/sharing/connectAccessWarning";
import { findResourceType, type ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import OutOfCreditsModal from "./components/billing/OutOfCreditsModal";
import { formatFullTimestamp } from "./utils/formatTimestamp";
import { copyToClipboard } from "./clipboard";
import { isImeComposing } from "./keyboardEvent";
import { ChatAttachmentGrid } from "./features/chat/attachments/ChatAttachmentGrid";
import { readChatAttachment } from "./features/chat/attachments/readChatAttachment";
import { ChatComposer } from "./features/chat/composer/ChatComposer";
import { FocusChip } from "./features/gadget-focus/FocusChip";
import { focusForChat, type PaneFocus, type TitledFocus } from "./features/gadget-focus/paneFocus";
import { composerDraftStorageKey } from "./features/chat/composer/draft/composerDraft";
import {
  findUnresolvedConflicts, listConflictedFiles, type UnresolvedConflict,
} from "./features/chat/mergeConflicts";
import { UnresolvedConflictsDialog } from "./features/chat/UnresolvedConflictsDialog";
import { UiBlockCard, type UiBlockCardProps } from "./features/chat/UiBlockCard";
import type { FileSnapshots } from "./features/chat/inlineFiles";
import { FileLink } from "./features/chat/FileLink";
import { FileImage, type FileImageLayout } from "./features/chat/FileImage";
import { parseInlineHtmlBlocks } from "@gadgets/workshop-shared/inline-html-blocks";
import { BlueprintProposalNotice } from "./features/blueprint-updates/BlueprintProposalNotice";
import { appliedBlueprintMerges } from "./features/blueprint-updates/blueprintProposal";

/**
 * The selected chat's live (accepted but not yet materialized) change row stream, delivered via
 * AiChatSubscriber.changeApplied() and buffered per chat. `subscribe` replays the currently
 * retained rows and then delivers each new row as it arrives -- synchronously from the
 * subscription callback, *before* the materialization watermark that absorbs it can prune the
 * buffer. That ordering is load-bearing: the server broadcasts a row and the "changes" message
 * that materializes it in the same step (e.g. at the live-window size cap), so a consumer fed
 * asynchronously would routinely miss the final row of each materialized batch. Rows a
 * consumer subscribes too late to see are covered by the durable snapshot's watermark instead
 * (see ChatCodeChanges.rowsThrough). Replay can redeliver rows a consumer has already seen;
 * consumers dedupe by stream position (the OT client does).
 */
export interface ChatLiveChangeRows {
  /** Which chat this stream belongs to (see ChatCodeChanges.chatId). */
  chatId: number;
  /** Subscribe to the row stream; returns the unsubscribe function. */
  subscribe(listener: (row: ChatChangeRow) => void): () => void;
}

/**
 * One event of the selected chat's edit-preview stream: the writeFile/editFile content the agent
 * is still generating (see AiChatStreamEvent's editPreviewStart for the model). `start` opens a
 * preview of the named call -- ending the previous call's delta stream, though *that* preview
 * stays displayed until its durable row or `clear` resolves it (tool calls execute only after
 * the whole model response streams, so several previews can finish before any row exists).
 * `delta` appends streamed text to the named call's preview; `clear` withdraws a preview whose
 * call will produce no row (it may name any call of the response, not just the streaming one);
 * `reset` is the mop-up that drops all preview state (turn ended, stream lost). The consumer
 * additionally resolves each preview when its durable change row arrives (see
 * WorkpieceCodeInterface), which is the ordinary end of a successful one.
 */
export type EditPreviewEvent = {
  kind: "start";
  toolCallId: string;
  workpieceId: WorkpieceId;
  filename: string;
  /** editFile's replaced text; absent for writeFile (the streamed text replaces the whole file). */
  textToReplace?: string;
} | {
  kind: "delta";
  toolCallId: string;
  delta: string;
} | {
  kind: "clear";
  toolCallId: string;
} | {
  kind: "reset";
};

/**
 * The selected chat's live edit-preview stream (see EditPreviewEvent), fed synchronously from
 * the chat subscription's stream events. `subscribe` replays the currently *streaming* preview
 * (as a start plus one delta) so a consumer attaching mid-stream still shows it; previews that
 * already finished streaming are not replayable -- a late joiner picks their content up from the
 * durable rows instead.
 */
export interface ChatLiveEditPreviews {
  /** Which chat this stream belongs to (see ChatCodeChanges.chatId). */
  chatId: number;
  /** Subscribe to the preview event stream; returns the unsubscribe function. */
  subscribe(listener: (event: EditPreviewEvent) => void): () => void;
}

// The currently-streaming preview retained per chat, for subscribe-time replay only (see
// ChatLiveEditPreviews.subscribe).
type StreamingEditPreview = {
  toolCallId: string;
  workpieceId: WorkpieceId;
  filename: string;
  textToReplace?: string;
  text: string;
};

/**
 * The selected chat's durable code-branch state, as one consistent snapshot: the chat's current
 * ChatCodeBase (pins, generation, epoch -- `codeBase` absent when the chat has none yet, which
 * reads as `{pins: [], generation: 0, revision: 0}`) together with the current epoch's
 * non-reverted "changes" messages composed into one change. The two are always derived together
 * -- the code view builds the chat's content as pin base trees + `epochChange` + live rows, and
 * pairing a stale epoch's changes with a fresh epoch's pins (or vice versa) would transiently
 * build nonsense. `rowsThrough` is the current generation's revision the composed changes'
 * watermarks reach: rows at or below it are already inside `epochChange`, and only later rows
 * still apply on top (see AiChatMessageBody.watermark). `undefined` while no chat is selected or
 * its metadata/history hasn't loaded; `epochChange` absent when the chat has recorded no code
 * changes this epoch.
 */
export interface ChatCodeChanges {
  /**
   * Which chat this snapshot describes: parent-owned state updates lag a chat switch by a
   * render, so consumers must ignore a snapshot whose chatId doesn't match their selection.
   */
  chatId: number;
  codeBase?: ChatCodeBase;
  epochChange?: CodeChange;
  rowsThrough: number;
}

// A workpiece the transcript offers to open: one card per creation recorded on a "changes"
// message (`createdGadgets` / `createdWorktrees`), so the two kinds can never be confused.
type CreatedWorkpieceCardInfo = {
  workpieceId: WorkpieceId;
  title: string;
} & (
  | {
      type: "gadget";
      // The creation hasn't been accepted yet: the gadget is a draft of this chat until then.
      isPending: boolean;
      // The output format this gadget was built as, inherited from the blueprint it came from.
      // Absent for a gadget built from scratch, which reads as a generic app.
      output?: BlueprintOutput;
    }
  // A worktree is private to its chat for life, so its creation is not a draft awaiting
  // acceptance (see AiChatMetadata.proposedChangeWorkpieces) and the card doesn't say so.
  | { type: "worktree" }
);

// The card's caption: what the workpiece is and what clicking does. A worktree has no app to
// preview; opening it lands on its code.
function describeCreatedWorkpiece(created: CreatedWorkpieceCardInfo): string {
  if (created.type === "worktree") return "Worktree · Click to open its code";
  const noun = formatOf(created.output).noun;
  return created.isPending
    ? `New ${noun.toLowerCase()} · Click to preview`
    : `${noun} · Click to open`;
}

function CreatedWorkpieceChatCard({
  created,
  onOpen,
}: {
  created: CreatedWorkpieceCardInfo;
  onOpen: () => void;
}) {
  return (
    <div className="group/createdApp relative w-full max-w-[440px]">
      <button
        type="button"
        onClick={onOpen}
        className="group flex w-full cursor-pointer items-stretch overflow-hidden rounded-2xl border border-kumo-line bg-kumo-base text-left shadow-[0_1px_2px_rgba(82,16,0,0.04)] transition-all duration-150 ease-out hover:-translate-y-px hover:shadow-[0_10px_28px_rgba(82,16,0,0.10)]"
      >
        <span
          className="relative grid w-[88px] flex-shrink-0 place-items-center overflow-hidden border-r border-kumo-line bg-kumo-tint/40"
          aria-hidden="true"
        >
          <span className="absolute inset-0 bg-gradient-to-br from-kumo-brand/[0.08] via-transparent to-transparent" />
          {created.type === "worktree" ? (
            <GitBranch size={28} weight="regular" className="text-kumo-subtle" />
          ) : (
            /* Drawn from the shared format vocabulary, so this card depicts a Document as a page
               rather than a generic window the moment formats exist. */
            <FormatMiniature output={created.output} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-3 pr-10">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium tracking-[-0.2px] text-kumo-default">
              {created.title}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-kumo-subtle">
              {created.type === "gadget" && created.isPending && (
                <span className="rounded-full bg-kumo-fill px-1.5 py-0.5 text-[10px] font-medium leading-none">
                  Draft
                </span>
              )}
              <span>{describeCreatedWorkpiece(created)}</span>
            </span>
          </span>
          <span className="grid h-7 w-7 flex-shrink-0 place-items-center rounded-full text-kumo-inactive transition-all duration-150 group-hover:bg-kumo-tint group-hover:text-kumo-default">
            <ArrowUpRight size={15} weight="bold" />
          </span>
        </span>
      </button>
    </div>
  );
}

/**
 * The file an agent is currently streaming edits into. Files are identified by (workpiece,
 * filename) pairs since a chat can edit multiple gadgets.
 */
export type ActiveFileTarget = {
  workpieceId: WorkpieceId;
  filename: string;
};

// One chat's buffered live change rows (see ChatLiveChangeRows): append-only `rows` with `seen`
// keys for dedupe (subscribe-replay redelivers retained rows). Pruning -- dropping rows a
// materialization watermark covered or a destructive generation bump erased -- replaces `rows`
// wholesale so consumers' cursors know to restart.
type ChatChangeRowBuffer = {
  rows: ChatChangeRow[];
  seen: Set<string>;
  // For the draft banner, which describes *human* draft edits only (rows carrying a
  // `submission`, i.e. produced by submitCodeChange -- agent edits flow through the same stream
  // but have their own streaming UI): when the newest such row arrived (rows don't carry
  // timestamps on the wire; arrival time is close enough for display).
  lastUserEditAt: Date | null;
};

const SHOW_THINKING_TRACES_KEY = "showThinkingTraces";

function getStoredShowThinkingTraces(): boolean {
  try {
    // Clean up the key this setting replaced.
    window.localStorage.removeItem("expandReasoningByDefault");
    return window.localStorage.getItem(SHOW_THINKING_TRACES_KEY) !== "false";
  } catch {
    return true;
  }
}

function persistShowThinkingTraces(show: boolean): void {
  try {
    window.localStorage.setItem(SHOW_THINKING_TRACES_KEY, show ? "true" : "false");
  } catch {
    // private mode / sandboxed iframes
  }
}

// Prune a chat's row buffer to the rows `keep` selects, replacing the array (a new identity
// tells consumers to re-read from the start). Returns whether anything was dropped.
function pruneChatChangeRows(
  buffers: Map<number, ChatChangeRowBuffer>,
  chatId: number,
  keep: (row: ChatChangeRow) => boolean,
): boolean {
  const buffer = buffers.get(chatId);
  if (!buffer) return false;
  const kept = buffer.rows.filter(keep);
  if (kept.length === buffer.rows.length) return false;
  if (kept.length === 0) {
    buffers.delete(chatId);
    return true;
  }
  buffer.rows = kept;
  buffer.seen = new Set(kept.map(row => `${row.generation}:${row.revision}`));
  return true;
}


const CAPSULE_LINK_PREFIX = "/__gadgets_capsule__/";
const CAPSULE_TOKEN_PREFIX = "GADGETS_CAPSULE_";
const CAPSULE_TOKEN_SUFFIX = "_TOKEN";

type MarkdownAstNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownAstNode[];
};

type TokenizedCapsuleMessage = {
  markdown: string;
  mentionsByToken: Map<string, Mention>;
};

function generateCapsuleToken(
  message: string,
  index: number,
  usedTokens: Set<string>,
) {
  let attempt = 0;
  while (true) {
    const suffix = attempt === 0 ? "" : `_${attempt}`;
    const token = `${CAPSULE_TOKEN_PREFIX}${index}${suffix}${CAPSULE_TOKEN_SUFFIX}`;
    if (!message.includes(token) && !usedTokens.has(token)) {
      return token;
    }
    attempt++;
  }
}

// A span of a message that renders as an object rather than as text. Capsules and formats share
// one pipeline; they differ only in what they draw and whether they carry authority.
type Mention =
  | { kind: "capsule"; capsule: CapsuleSpecifier }
  | { kind: "format"; format: MessageFormatRef };

function mentionText(mention: Mention): string {
  return mention.kind === "capsule"
      ? mention.capsule.description.title
      : mention.format.noun;
}

function buildTokenizedCapsuleMessage(
  message: string,
  capsules: CapsuleSpecifier[] | undefined,
  formats: MessageFormatRef[] | undefined,
): TokenizedCapsuleMessage {
  const spans = [
    ...(capsules ?? []).map(capsule =>
        ({position: capsule.position, length: capsule.length,
          mention: {kind: "capsule", capsule} as Mention})),
    ...(formats ?? []).map(format =>
        ({position: format.position, length: format.length,
          mention: {kind: "format", format} as Mention})),
  ].toSorted((a, b) => a.position - b.position);

  const usedTokens = new Set<string>();
  const mentionsByToken = new Map<string, Mention>();
  let markdown = "";
  let pos = 0;

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    // Spans are validated non-overlapping server-side, but a stored message predates that check and
    // is replayed verbatim, so skip anything that would rewind the cursor.
    if (span.position < pos) continue;
    const token = generateCapsuleToken(message, i, usedTokens);
    usedTokens.add(token);
    mentionsByToken.set(token, span.mention);
    markdown += message.slice(pos, span.position);
    markdown += token;
    pos = span.position + span.length;
  }

  markdown += message.slice(pos);
  return { markdown, mentionsByToken };
}

function splitTextOnCapsuleTokens(
  value: string,
  mentionsByToken: Map<string, Mention>,
): MarkdownAstNode[] | null {
  const tokens = [...mentionsByToken.keys()];
  const parts: MarkdownAstNode[] = [];
  let cursor = 0;
  let foundToken = false;

  while (cursor < value.length) {
    let nextIndex = -1;
    let nextToken: string | null = null;

    for (const token of tokens) {
      const index = value.indexOf(token, cursor);
      if (index !== -1 && (nextIndex === -1 || index < nextIndex)) {
        nextIndex = index;
        nextToken = token;
      }
    }

    if (nextToken === null) {
      break;
    }

    foundToken = true;
    if (nextIndex > cursor) {
      parts.push({
        type: "text",
        value: value.slice(cursor, nextIndex),
      });
    }

    parts.push({
      type: "link",
      url: `${CAPSULE_LINK_PREFIX}${encodeURIComponent(nextToken)}`,
      children: [
        {
          type: "text",
          value: (() => {
            const mention = mentionsByToken.get(nextToken);
            return mention ? mentionText(mention) : nextToken;
          })(),
        },
      ],
    });

    cursor = nextIndex + nextToken.length;
  }

  if (!foundToken) {
    return null;
  }

  if (cursor < value.length) {
    parts.push({
      type: "text",
      value: value.slice(cursor),
    });
  }

  return parts;
}

function replaceCapsuleTokensInTree(
  node: MarkdownAstNode,
  mentionsByToken: Map<string, Mention>,
) {
  if (!node.children || node.children.length === 0) {
    return;
  }

  const nextChildren: MarkdownAstNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      const replacementNodes = splitTextOnCapsuleTokens(
        child.value,
        mentionsByToken,
      );
      if (replacementNodes) {
        nextChildren.push(...replacementNodes);
        continue;
      }
    }

    if (child.type !== "code" && child.type !== "inlineCode") {
      replaceCapsuleTokensInTree(child, mentionsByToken);
    }
    nextChildren.push(child);
  }

  node.children = nextChildren;
}

function createCapsuleRemarkPlugin(mentionsByToken: Map<string, Mention>) {
  return function capsuleRemarkPlugin() {
    return (tree: MarkdownAstNode) => {
      replaceCapsuleTokensInTree(tree, mentionsByToken);
    };
  };
}

function replaceNewlinesWithBreaks(node: MarkdownAstNode) {
  if (!node.children) return;
  node.children = node.children.flatMap((child): MarkdownAstNode[] => {
    if (child.type === "text" && child.value?.includes("\n")) {
      return child.value.split(/\r?\n/).flatMap((line, index): MarkdownAstNode[] => [
        ...(index > 0 ? [{ type: "break" }] : []),
        ...(line ? [{ type: "text", value: line }] : []),
      ]);
    }
    replaceNewlinesWithBreaks(child);
    return [child];
  });
}

// Renders a user's single newline as a hard break. Done in the tree rather than with
// `white-space: pre-wrap`, which also shows the newlines Markdown puts between block elements,
// adding a blank line between every list item.
function lineBreaksRemarkPlugin() {
  return replaceNewlinesWithBreaks;
}

/**
 * What a `createGadget` call produced. Read from the gadget's own stamped output rather than
 * re-derived from the blueprint, so any blueprint declaring a format counts, not just promoted
 * ones. Undefined for a plain gadget, a still-streaming call, or a log predating formats.
 */
export function resolveToolCallOutput(
  tc: AiToolCall,
  outputOfWorkpiece: (gadgetId: WorkpieceId) => BlueprintOutput | undefined,
): BlueprintOutput | undefined {
  if (tc.toolName !== "createGadget") return undefined;
  const gadgetId = (tc.output as { gadgetId?: unknown } | undefined)?.gadgetId;
  return typeof gadgetId === "number" ? outputOfWorkpiece(gadgetId) : undefined;
}

type PhosphorIcon = typeof MagnifyingGlass;

type ActionChatMessage = Extract<AiChatMessage, { type: "action" }>;
type ChangeChatMessage = Extract<AiChatMessage, { type: "changes" }>;
// A workpiece created by a turn's pending changes (see `createdGadgets` on the "changes" message
// body). Reverting the turn deletes it, so discard affordances name it. Worktrees don't count:
// no revert deletes a worktree (see `createdWorktrees`).
type CreatedWorkpieceName = { type: "gadget"; title: string };

type PendingTurnChanges = {
  revertFrom: number;
  through: number;
  createdWorkpieces: CreatedWorkpieceName[];
};

// The creations one "changes" message records that reverting it would delete.
function createdWorkpiecesOf(m: ChangeChatMessage): CreatedWorkpieceName[] {
  return (m.createdGadgets ?? []).map(({ title }) => ({ type: "gadget" as const, title }));
}

// Whether the message records nothing but worktree creations. Reverting such a message changes
// nothing, since no revert deletes a worktree, so it gets no discard affordance.
function recordsOnlyWorktreeCreations(m: ChangeChatMessage): boolean {
  return !!m.createdWorktrees?.length && m.change === undefined && !m.pins?.length &&
    !m.createdGadgets?.length && !m.addedBindings?.length && !m.worktreeCommits?.length &&
    m.mainlineMerge === undefined && !m.conversionBoundary;
}

// `output` names a format when the call is known to be producing one, so the row can use its icon.
function getToolIcon(
  toolName: AiToolCall["toolName"] | null | undefined,
  output?: BlueprintOutput,
): PhosphorIcon {
  if (output) return FORMAT_ICONS[output.icon];
  switch (toolName) {
    case "readFile":
    case "writeFile":
      return FileIcon;
    case "editFile":
      return PencilSimple;
    case "executeCode":
      return Terminal;
    case "webFetch":
      return Globe;
    case "grep":
    case "describeBinding":
      return MagnifyingGlass;
    case "setBindingHook":
    case "setGadgetBinding":
    case "saveCapsuleAsBinding":
      return LinkSimple;
    case "createGadget":
      return Plus;
    case "createWorktree":
      return GitBranch;
    case "listBlueprints":
      return Blueprint;
    case "observeUserChanges":
      return MagnifyingGlass;
    case "giveUp":
      return Question;
    default:
      return Question;
  }
}

const userBubbleClassName = `themed-user-bubble-shadow w-fit max-w-[min(680px,78%)] rounded-[24px] rounded-br-lg border border-transparent bg-kumo-bubble-user px-4 py-2.5 text-[14px] leading-[22px] tracking-[-0.25px] text-kumo-default ${styles.markdownContent}`;

function WorkIcon({ Icon }: { Icon: PhosphorIcon }) {
  return <Icon size={15} className="text-kumo-inactive" />;
}

// Splices inline nodes into plain text at recorded positions, so a slash command and a format each
// only have to know where they sit.
//
// The plain-text counterpart to the markdown path's token substitution (see
// buildTokenizedCapsuleMessage): markdown needs tokens because it reflows the text it is given,
// while text rendered as typed can be cut at the offsets directly.
function TextWithMentions(
  { text, mentions }: {
    text: string;
    // `length` 0 inserts between characters, for something that was removed from the text.
    mentions: { key: string; position: number; length: number; node: ReactNode }[];
  },
) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const mention of [...mentions].toSorted((a, b) => a.position - b.position)) {
    // Anything that would rewind the cursor is skipped: overlapping spans have no meaning, and
    // stored messages predate the validation that now refuses them.
    if (mention.position < cursor || mention.position > text.length) continue;
    if (mention.position > cursor) parts.push(text.slice(cursor, mention.position));
    parts.push(<Fragment key={mention.key}>{mention.node}</Fragment>);
    cursor = mention.position + mention.length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

// Renders a user message that invoked a slash command: their words, with the command shown back
// where they typed it and any formats they named as chips. What the command expanded into is the
// agent's context, and isn't shown.
function SlashCommandMention(
  { name, args, id, commandPosition, formats, getOverseer }: {
    name?: string;
    args: string;
    id: SlashCommandId;
    commandPosition?: number;
    formats?: MessageFormatRef[];
    getOverseer: OverseerSource;
  },
) {
  const choice = useSlashCommandChoice(getOverseer, name ? id : undefined);
  const mention = name ? <span className="text-kumo-brand">/{name}</span> : null;
  const command = choice
    ? (
      <Tooltip
        content={
          <span className="block max-w-xs">
            {/* No `block` here: it would outrank the `-webkit-box` that line-clamp needs.
                An explicit leading is required: the clamp reserves a whole number of lines at
                the *inherited* line height, so without one the reserved box and the rendered
                lines disagree and the last line is sliced through the middle. Two lines rather
                than three keeps the whole tooltip inside its own height budget. */}
            <span className="line-clamp-2 leading-[18px]">{choice.description}</span>
            {/* Provider, then whatever identifies the command within it: for a skill that is
                its collection and path. Same line the picker shows. */}
            <span className="mt-0.5 block truncate text-kumo-subtle">
              {[choice.providerLabel, choice.resourceLabel].filter(Boolean).join(" · ")}
            </span>
          </span>
        }
        asChild
      >
        {mention}
      </Tooltip>
    )
    : mention;

  if (!name) return <>{args}</>;

  // The command was cut out of `args`, taking one adjoining space with it, so put a space back on
  // whichever side now runs into a word.
  const at = Math.min(commandPosition ?? 0, args.length);
  const spaceBefore = at > 0 && !/\s$/.test(args.slice(0, at));
  const spaceAfter = at < args.length && !/^\s/.test(args.slice(at));

  return (
    <TextWithMentions
      text={args}
      mentions={[
        {
          key: "command",
          position: at,
          length: 0,
          node: <>{spaceBefore ? " " : ""}{command}{spaceAfter ? " " : ""}</>,
        },
        ...(formats ?? []).map((format, i) => ({
          key: `format-${i}`,
          position: format.position,
          length: format.length,
          node: <FormatMention format={format} />,
        })),
      ]}
    />
  );
}

function CapsuleMention({ capsule }: { capsule: CapsuleSpecifier }) {
  const { authenticatedApi } = useAuthenticatedApi();
  const vendorBranding = useVendorBranding(authenticatedApi);
  const logo = capsule.vendorId ? vendorBranding.get(capsule.vendorId)?.logoUrl : undefined;
  const safeUrl = safeExternalUrl(capsule.description.url);
  const body = (
    <>
      {logo && <img src={logo} alt="" className={styles.capsuleMentionLogo} />}
      {capsule.description.title}
    </>
  );
  return safeUrl ? (
    <a
      href={safeUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={styles.capsuleMention}
    >
      {body}
    </a>
  ) : (
    <span className={styles.capsuleMention}>{body}</span>
  );
}

// A format the message named, drawn the way the composer drew it. Shares the capsule's chip
// styling so a message reads the same as the draft it came from. Not a link: a format names
// nothing the user can open.
function FormatMention({ format }: { format: MessageFormatRef }) {
  const Icon = FORMAT_ICONS[format.icon];
  return (
    <span className={styles.capsuleMention}>
      <Icon size={13} className={styles.formatMentionIcon} />
      {format.noun}
    </span>
  );
}

// What a sent message told the agent the user was focused on, under its bubble.
function MessageFocusChip({ focus, onOpenFocus }: {
  focus: TitledFocus;
  onOpenFocus: (focus: TitledFocus) => void;
}) {
  return (
    <div className="mt-1 flex max-w-[min(680px,78%)] justify-end">
      <FocusChip focus={focus} onOpen={() => onOpenFocus(focus)} />
    </div>
  );
}

function CodeBlock({ children, ...props }: ComponentPropsWithoutRef<"pre">) {
  const code = isValidElement<{ children?: ReactNode }>(children) &&
      typeof children.props.children === "string"
    ? children.props.children.replace(/\n$/, "")
    : "";

  return (
    <div className={styles.codeBlock}>
      <pre {...props}>{children}</pre>
      <button
        type="button"
        className={styles.codeCopyButton}
        onClick={() => void copyToClipboard(code)}
        aria-label="Copy code"
        title="Copy code"
      >
        <ClipboardIcon size={16} />
      </button>
    </div>
  );
}

// ReactMarkdown owns the image props. Context keeps its renderer's identity stable when files
// arrive, so previously pinned files keep their downloaded bytes.
const MarkdownFiles = createContext<{files?: FileSnapshots; layout?: FileImageLayout}>({});
const MarkdownImage: NonNullable<Components["img"]> = ({ node: _node, src, alt, title, ...props }) => {
  const {files, layout} = useContext(MarkdownFiles);
  if (typeof src === "string" && src.startsWith("worktree://")) {
    return files
      ? <FileImage key={files.oids[src] ?? src} oid={files.oids[src]} alt={alt} title={title} readBlob={files.readBlob} layout={layout} />
      : <span>{alt}</span>;
  }
  return <img {...props} src={src || undefined} alt={alt} title={title} />;
};
const MarkdownFileLink = ({ source, children, title }: { source: string; children: ReactNode; title?: string }) => {
  const {files} = useContext(MarkdownFiles);
  return <FileLink key={files?.oids[source] ?? source} source={source} files={files} title={title}>{children}</FileLink>;
};
const markdownUrlTransform: UrlTransform = (url, key, node) =>
  ((key === "src" && node.tagName === "img") || (key === "href" && node.tagName === "a")) && url.startsWith("worktree://")
    ? url : defaultUrlTransform(url);

function getMarkdownComponents(
  mentionsByToken?: Map<string, Mention>,
): Components {
  return {
    img: MarkdownImage,
    pre: ({ node: _node, ...props }) => <CodeBlock {...props} />,
    table: ({ node: _node, children, ...props }) => (
      <div className={styles.markdownTableWrapper}>
        <table {...props}>{children}</table>
      </div>
    ),
    a: ({ node: _node, href, children, ...props }) => {
      if (href?.startsWith(CAPSULE_LINK_PREFIX) && mentionsByToken) {
        const token = decodeURIComponent(href.slice(CAPSULE_LINK_PREFIX.length));
        const mention = mentionsByToken.get(token);
        if (mention) {
          return mention.kind === "capsule"
              ? <CapsuleMention capsule={mention.capsule} />
              : <FormatMention format={mention.format} />;
        }
      }

      if (href?.startsWith("worktree://")) {
        return <MarkdownFileLink source={href} title={props.title}>{children}</MarkdownFileLink>;
      }
      const safeHref = safeExternalUrl(href);
      if (!safeHref) {
        return <>{children}</>;
      }

      return (
        <a
          {...props}
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
        >
          {children}
        </a>
      );
    },
  };
}

const MARKDOWN_COMPONENTS_NO_CAPSULES = getMarkdownComponents();

/**
 * Exported for unit testing (see ChatInterface.markdown.test.ts). `preserveLineBreaks` renders
 * single newlines as hard breaks, for text people typed rather than Markdown a model wrote.
 */
export const MarkdownMessage = memo(function MarkdownMessage(
  { message, capsules, formats, preserveLineBreaks, files, fileLayout }: {
    message: string;
    capsules?: CapsuleSpecifier[];
    formats?: MessageFormatRef[];
    preserveLineBreaks?: boolean;
    files?: FileSnapshots;
    fileLayout?: FileImageLayout;
  },
): ReactNode {
  const tokenizedMessage = useMemo(
    () => capsules?.length || formats?.length
      ? buildTokenizedCapsuleMessage(message, capsules, formats)
      : null,
    [capsules, formats, message],
  );
  const components = useMemo(
    () => tokenizedMessage
      ? getMarkdownComponents(tokenizedMessage.mentionsByToken)
      : MARKDOWN_COMPONENTS_NO_CAPSULES,
    [tokenizedMessage],
  );
  const remarkPlugins = useMemo(
    () => [
      remarkGfm,
      ...(tokenizedMessage ? [createCapsuleRemarkPlugin(tokenizedMessage.mentionsByToken)] : []),
      ...(preserveLineBreaks ? [lineBreaksRemarkPlugin] : []),
    ],
    [preserveLineBreaks, tokenizedMessage],
  );

  const fileContext = useMemo(() => ({files, layout: fileLayout}), [files, fileLayout]);
  return (
    <MarkdownFiles value={fileContext}><ReactMarkdown
      skipHtml={true}
      remarkPlugins={remarkPlugins}
      components={components}
      urlTransform={markdownUrlTransform}
    >
      {tokenizedMessage?.markdown ?? message}
    </ReactMarkdown></MarkdownFiles>
  );
});

// Shows text as code, in a fence longer than any backtick run inside it.
function asCodeBlock(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}html\n${text}\n${fence}`;
}

type AnswerBlocks = Omit<UiBlockCardProps, "block">;

/**
 * An agent answer: Markdown prose, with each `<inline-html>` block drawn as a live view. A block
 * draws as it streams, and shows as code if its stored answer never closed it.
 */
export const AgentAnswer = (
  { message, blocks, streaming }: { message: string; blocks: AnswerBlocks; streaming: boolean },
): ReactNode => {
  // ChatInterface renders every message again on each streamed delta; an answer is parsed only
  // when it changes.
  const parts = useMemo(() => parseInlineHtmlBlocks(message, { streaming }), [message, streaming]);
  // The caller rebuilds blocks, but unchanged pins must not invalidate MarkdownMessage's memo.
  const oids = blocks.files?.oids, readBlob = blocks.files?.readBlob;
  const files = useMemo(() => oids && readBlob ? { oids, readBlob } : undefined, [oids, readBlob]);

  const imageLayout = useMemo(() => ({scrollRoot: blocks.scrollRoot, onHeightChange: blocks.onHeightChange}),
      [blocks.scrollRoot, blocks.onHeightChange]);
  return parts.map((part, i) => {
    switch (part.kind) {
      case "text":
        return <MarkdownMessage key={i} message={part.text} files={files} fileLayout={imageLayout} />;
      case "block":
      case "open":
        // An open block's view stays the closed block's: the same component, at the same place.
        return part.kind === "open" && !streaming
          ? <MarkdownMessage key={i} message={asCodeBlock(part.text)} />
          : <UiBlockCard key={i} {...blocks} files={files} block={part} />;
    }
  });
};

const ToolCallDetails = memo(function ToolCallDetails(
  { toolCall: tc }: { toolCall: AiToolCall },
) {
  return (
    <div className="space-y-2">
      {tc.error && (
        <pre className="rounded-xl border border-kumo-danger/20 bg-kumo-danger-tint/40 p-3 font-mono text-[12px] leading-[18px] text-kumo-danger whitespace-pre-wrap">
          {tc.error}
        </pre>
      )}
      {tc.toolName === "executeCode" ? (
        <>
          <span className="font-mono text-[11px] leading-4 text-kumo-inactive uppercase tracking-[0.08em]">
            Code
          </span>
          <pre className="max-h-56 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
            {tc.input.code}
          </pre>
          {tc.output && (
            <>
              <span className="font-mono text-[11px] leading-4 text-kumo-inactive uppercase tracking-[0.08em]">
                Output
              </span>
              <pre className="max-h-56 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
                {tc.output}
              </pre>
            </>
          )}
        </>
      ) : tc.toolName === "describeBinding" && tc.output !== undefined ? (
        // The description names the binding it describes, so the input would only repeat it.
        <pre className="max-h-96 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
          {tc.output}
        </pre>
      ) : (
        <pre className="max-h-56 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
          {JSON.stringify(tc.input, null, 2)}
        </pre>
      )}
    </div>
  );
});

const ObservationDetails = memo(function ObservationDetails(
  { observation }: { observation: ObservationChatMessage },
) {
  const log = observation.actionLog;
  const safeResourceUrl = safeExternalUrl(log.resourceUrl);
  const metadata = log.resourceTitle;

  return (
    <div className="px-1 py-1.5 text-[13px] leading-[19px] tracking-[-0.25px]">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center">
          <WorkIcon Icon={MagnifyingGlass} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="m-0 font-medium text-kumo-default">
            {log.description.title}
          </p>
          {metadata && (
            <p className="mt-0.5 mb-0 truncate text-[12px] leading-4 text-kumo-inactive">
              {safeResourceUrl && log.resourceTitle ? (
                <a
                  href={safeResourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:underline"
                >
                  {metadata}
                </a>
              ) : metadata}
            </p>
          )}
          <div className="mt-1.5 text-[12px] leading-[18px] tracking-[-0.2px] text-kumo-subtle">
            <MarkdownMessage message={log.description.description} />
          </div>
          <ActionFields fields={entryFields(log)} className="mt-2" />
        </div>
      </div>
    </div>
  );
});

function renderActivityMarkdown(text: string): ReactNode {
  return (
    <div className={`min-w-0 ${styles.markdownContent}`}>
      <MarkdownMessage message={text} />
    </div>
  );
}

function renderActivityToolDetails(toolCall: AiToolCall): ReactNode {
  return <ToolCallDetails toolCall={toolCall} />;
}

function renderActivityObservationDetails(observation: ObservationChatMessage): ReactNode {
  return <ObservationDetails observation={observation} />;
}

function renderActivityCallIcon(
  toolName: AiToolCall["toolName"] | null | undefined,
  output?: BlueprintOutput,
): ReactNode {
  return <WorkIcon Icon={getToolIcon(toolName, output)} />;
}

const WorkUndoFooter = memo(function WorkUndoFooter({
  changeSequence,
  timestamp,
  isTrailing,
  createdWorkpieces,
  disabled = false,
  standalone = false,
  onRevert,
}: {
  changeSequence: number;
  timestamp: Date;
  isTrailing?: boolean;
  createdWorkpieces?: CreatedWorkpieceName[];
  disabled?: boolean;
  standalone?: boolean;
  onRevert: (sequence: number) => void;
}) {
  const label = getDiscardLabel(isTrailing, createdWorkpieces);
  const visibilityClass = standalone
    ? "opacity-100"
    : "opacity-100 transition-opacity duration-150 ease-out sm:opacity-0 sm:group-hover/work:opacity-100 sm:group-focus-within/work:opacity-100";
  return (
    <div className={`ml-0 mt-0.5 flex items-center gap-1 ${visibilityClass}`}>
      <Tooltip content={label} asChild>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onRevert(changeSequence)}
          className="flex cursor-pointer items-center rounded-md p-1 text-kumo-inactive transition-[color,opacity,transform] duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-40"
          aria-label={label}
        >
          <ArrowUUpLeft size={15} />
        </button>
      </Tooltip>
      <Tooltip content={formatFullTimestamp(timestamp)} asChild>
        <span className="px-1 font-mono text-[11px] leading-4 text-kumo-inactive">
          {timestamp.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </span>
      </Tooltip>
    </div>
  );
});


// Helper to compute the state of messages (merged/reverted status and active changes)
interface MessageState {
  // Map from sequence number to status for change messages
  changeStatus: Map<number, "pending" | "merged" | "reverted">;

  // Map from merge/revert sequence to the timestamp they reference
  mergeTimestamps: Map<number, Date>; // sequence -> timestamp of merged-through message
  revertTimestamps: Map<number, Date>; // sequence -> timestamp of reverted-from message
}

type ChatDisplayEntry =
  | {
      // Announces a compaction. Sits at the user's request when one produced it -- carrying who
      // asked, since the row reads as their action -- and at the cut otherwise.
      type: "compactionBoundary";
      key: string;
      boundary: CompactionBoundary;
      requestedBy?: AiChatAuthorInfo;
      // How much of the thread the cut spared, counted in rows between it and this announcement.
      keptRows?: number;
    }
  | {
      // Where the messages the agent still holds verbatim begin, for a boundary announced further
      // down. Shown only while that summary is open, so the two halves are read together.
      type: "compactionCut";
      key: string;
      boundary: CompactionBoundary;
    }
  | {
      type: "modelChange";
      key: string;
      author: AiChatAuthorInfo;
      sequence: number;
    }
  | {
      type: "message";
      key: string;
      message: AiChatMessage;
      slashCommand?: Extract<AiChatMessage, {type: "slashCommand"}>;
      toolCalls?: AiToolCall[];
      workItems?: WorkActivityItem[];
      workSummary?: WorkActivitySummary | null;
      lastMessageSequence?: number;
      lastWorkSequence?: number;
      // The agent's answer still streaming, drawn as the message it will become.
      streaming?: true;
    }
  | {
      type: "workRun";
      key: string;
      chatId: number;
      firstSequence: number;
      leadingThought?: { key: string; sequence: number; reasoning: string };
      toolCalls: AiToolCall[];
      workItems: WorkActivityItem[];
      workSummary: WorkActivitySummary | null;
      lastMessageSequence: number;
      lastWorkSequence: number;
      lastMessageTimestamp: Date;
    }
  | {
      type: "turnRollup";
      key: string;
      firstSequence: number;
      entries: RolledUpDisplayEntry[];
      summary: WorkActivitySummary;
      lastMessageSequence: number;
      lastWorkSequence: number;
      isLivePrefix?: boolean;
      lastMessageTimestamp: Date;
    }
  | {
      type: "savedChanges";
      key: string;
      message: ChangeChatMessage;
    }
  | {
      // Blueprint releases someone proposed merging into gadgets (see
      // GadgetClient.applyBlueprint()). Unlike saved edits, the row outlives the proposal's
      // acceptance or discard: the agent's review of a merge follows it with no message from
      // anyone in between, and would otherwise be answering nothing.
      type: "blueprintProposal";
      key: string;
      message: ChangeChatMessage;
      merges: BlueprintMerge[];
      status: "pending" | "merged" | "reverted";
      /** Whether an agent has written in the chat since, as the one reviewing a merge does. */
      agentFollowed: boolean;
    };

type RolledUpDisplayEntry = Extract<ChatDisplayEntry, { type: "workRun" | "message" }>;

// Only agent-initiated observations belong inside the agent's work run. Gadget-initiated
// observations (`from === "gadget"`) happen independently when the user interacts with a gadget
// and must stay separate entries that terminate any preceding agent work run.
function isAgentObservationMessage(msg: AiChatMessage): msg is ObservationChatMessage {
  return (
    msg.type === "action" &&
    msg.actionLog?.type === "observation" &&
    msg.actionLog.from === "agent"
  );
}

type WorkMessageParts = {
  toolCalls: AiToolCall[];
  items: WorkActivityItem[];
  leadingThought?: { key: string; sequence: number; reasoning: string };
  lastAgentMessageSequence: number | null;
  lastWorkSequence: number;
  lastWorkTimestamp: Date;
};

// Tool-only turns can leave behind empty assistant messages. Don't render them as transcript rows.
function isEmptyAssistantMessage(msg: AiChatMessage): boolean {
  return (
    msg.type === "message" &&
    msg.author.type !== "user" &&
    !msg.message.trim() &&
    !msg.reasoning?.trim() &&
    (!msg.toolCalls || msg.toolCalls.length === 0)
  );
}

// Assistant steps with tool calls (even when accompanied by reasoning), observation actions, and
// gadget uses belong to a collapsible work run rather than separate transcript rows.
function getWorkOnlyMessageParts(
  msg: AiChatMessage,
  isStartOfRun: boolean,
  rowKey?: string,
): WorkMessageParts | null {
  if (isAgentObservationMessage(msg)) {
    return {
      toolCalls: [],
      items: [{ kind: "observation", key: stepKeyForObservation(msg.chatId, msg.sequence), message: msg }],
      lastAgentMessageSequence: null,
      lastWorkSequence: msg.sequence,
      lastWorkTimestamp: msg.timestamp,
    };
  }

  if (msg.type === "useGadget") {
    return {
      toolCalls: [],
      items: [{ kind: "useGadget", key: stepKeyForGadgetUse(msg.chatId, msg.sequence), message: msg }],
      lastAgentMessageSequence: null,
      lastWorkSequence: msg.sequence,
      lastWorkTimestamp: msg.timestamp,
    };
  }

  if (
    msg.type === "message" &&
    msg.author.type !== "user" &&
    !msg.message.trim() &&
    !!msg.toolCalls &&
    msg.toolCalls.length > 0
  ) {
    const visibleCalls = transcriptToolCalls(msg.toolCalls);
    const reasoning = msg.reasoning?.trim();
    const items: WorkActivityItem[] = [];
    let leadingThought: { key: string; sequence: number; reasoning: string } | undefined;

    if (reasoning) {
      if (isStartOfRun) {
        leadingThought = {
          key: `thought-${rowKey ?? `msg-${msg.chatId}-${msg.sequence}`}`,
          sequence: msg.sequence,
          reasoning,
        };
      } else {
        items.push(
          makeThoughtActivityItem(
            msg.chatId,
            msg.sequence,
            reasoning,
            rowKey ? `thought-${rowKey}` : undefined,
          ),
        );
      }
    }

    for (const call of visibleCalls) {
      items.push({ kind: "call", key: stepKeyForCall(call.toolCallId), call });
    }

    return {
      toolCalls: msg.toolCalls,
      items,
      leadingThought,
      lastAgentMessageSequence: msg.sequence,
      lastWorkSequence: msg.sequence,
      lastWorkTimestamp: msg.timestamp,
    };
  }

  return null;
}

function appendWorkParts(target: WorkMessageParts, source: WorkMessageParts) {
  target.toolCalls.push(...source.toolCalls);
  target.items.push(...source.items);
  target.lastWorkSequence = source.lastWorkSequence;
  target.lastWorkTimestamp = source.lastWorkTimestamp;
  if (source.lastAgentMessageSequence !== null) {
    target.lastAgentMessageSequence = source.lastAgentMessageSequence;
  }
}

function hasInlineHtmlBlock(text: string): boolean {
  if (!text.includes("<inline-html")) return false;
  return parseInlineHtmlBlocks(text).some((part) => part.kind !== "text");
}

function hasWorkItems(items: readonly WorkActivityItem[]): boolean {
  return items.some((item) => item.kind !== "thought");
}

function entryWorkGroupCount(entry: RolledUpDisplayEntry): number {
  return entry.workSummary && entry.workSummary.workCount > 0 ? 1 : 0;
}

function entryLastSequence(entry: RolledUpDisplayEntry): number {
  return entry.type === "workRun"
    ? entry.lastMessageSequence
    : entry.lastMessageSequence ?? entry.message.sequence;
}

function entryLastWorkSequence(entry: RolledUpDisplayEntry): number {
  return entry.type === "workRun"
    ? entry.lastWorkSequence
    : entry.lastWorkSequence ?? entry.message.sequence;
}

function entryFirstSequence(entry: RolledUpDisplayEntry): number {
  return entry.type === "workRun" ? entry.firstSequence : entry.message.sequence;
}

function entryLastTimestamp(entry: RolledUpDisplayEntry): Date {
  return entry.type === "workRun" ? entry.lastMessageTimestamp : entry.message.timestamp;
}

// Matches the committed grouping rule: live provisional calls extend the trailing entry when it
// is a `workRun` or a durable `message` that already carries tool calls.
function canAttachLiveWorkToEntry(entry: ChatDisplayEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.type === "workRun") return true;
  return (
    entry.type === "message" &&
    !entry.streaming &&
    Boolean(entry.toolCalls && entry.toolCalls.length > 0)
  );
}

const inlineHtmlBlockCache = new WeakMap<AiChatMessage, boolean>();

function messageHasInlineHtmlBlock(msg: Extract<AiChatMessage, { type: "message" }>): boolean {
  const cached = inlineHtmlBlockCache.get(msg);
  if (cached !== undefined) return cached;
  const result = hasInlineHtmlBlock(msg.message);
  inlineHtmlBlockCache.set(msg, result);
  return result;
}

function isRollupEligible(entry: ChatDisplayEntry): entry is RolledUpDisplayEntry {
  if (entry.type === "workRun") {
    return entry.workSummary !== null && entry.workSummary.workCount > 0;
  }
  if (entry.type !== "message" || entry.streaming) return false;
  const msg = entry.message;
  if (msg.type !== "message" || msg.author.type !== "agent") return false;
  if (msg.embeds && Object.keys(msg.embeds).length > 0) return false;
  if (messageHasInlineHtmlBlock(msg)) return false;
  return true;
}

function makeTurnRollup(
  entries: RolledUpDisplayEntry[],
  outputOf?: ToolOutputResolver,
  isLivePrefix?: boolean,
): Extract<ChatDisplayEntry, { type: "turnRollup" }> {
  const allItems: WorkActivityItem[] = [];
  for (const entry of entries) {
    if (entry.type === "workRun") {
      allItems.push(...entry.workItems);
    } else if (entry.workItems) {
      allItems.push(...entry.workItems);
    }
  }
  const first = entries[0];
  const last = entries[entries.length - 1];
  const firstSeq = entryFirstSequence(first);
  const chatId = first.type === "workRun" ? first.chatId : first.message.chatId;
  const key = `rollup-${chatId}-${firstSeq}`;
  return {
    type: "turnRollup",
    key,
    firstSequence: firstSeq,
    entries,
    summary: summarizeWorkItems(allItems, outputOf, key),
    lastMessageSequence: entryLastSequence(last),
    lastWorkSequence: entryLastWorkSequence(last),
    lastMessageTimestamp: entryLastTimestamp(last),
    ...(isLivePrefix ? { isLivePrefix: true } : {}),
  };
}

function rollUpDisplayEntries(
  entries: ChatDisplayEntry[],
  options: { isAgentActive?: boolean; hasLiveWorkAfter?: boolean; outputOf?: ToolOutputResolver },
): ChatDisplayEntry[] {
  const out: ChatDisplayEntry[] = [];
  const tail = entries[entries.length - 1];
  const lastDurableIndex = tail?.type === "message" && tail.streaming
    ? entries.length - 2
    : entries.length - 1;

  for (let i = 0; i < entries.length; ) {
    const entry = entries[i];
    if (!isRollupEligible(entry)) {
      out.push(entry);
      i++;
      continue;
    }

    const run: RolledUpDisplayEntry[] = [];
    let j = i;
    while (j < entries.length) {
      const candidate = entries[j];
      if (!isRollupEligible(candidate)) break;
      run.push(candidate);
      j++;
    }

    const touchesLiveEnd = Boolean(options.isAgentActive) && j - 1 === lastDurableIndex;

    if (touchesLiveEnd) {
      // Provisional calls extending the trailing entry (a `workRun` or a `message` with tool calls)
      // belong to that same active group rather than starting a new independent group.
      const liveStartsNewGroup =
        Boolean(options.hasLiveWorkAfter) && !canAttachLiveWorkToEntry(run[run.length - 1]);
      if (liveStartsNewGroup) {
        const workGroups = run.reduce((sum, item) => sum + entryWorkGroupCount(item), 0);
        if (workGroups >= ROLLUP_MIN_WORK_GROUPS) {
          out.push(makeTurnRollup(run, options.outputOf, true));
        } else {
          out.push(...run);
        }
      } else {
        let lastWorkIdx = -1;
        for (let k = run.length - 1; k >= 0; k--) {
          if (entryWorkGroupCount(run[k]) > 0) {
            lastWorkIdx = k;
            break;
          }
        }
        if (lastWorkIdx > 0) {
          const prefix = run.slice(0, lastWorkIdx);
          const prefixWorkGroups = prefix.reduce((sum, item) => sum + entryWorkGroupCount(item), 0);
          if (prefixWorkGroups >= ROLLUP_MIN_WORK_GROUPS) {
            out.push(makeTurnRollup(prefix, options.outputOf, true));
            out.push(...run.slice(lastWorkIdx));
          } else {
            out.push(...run);
          }
        } else {
          out.push(...run);
        }
      }
    } else {
      // Walk past trailing work runs and reasoning-only records so the agent's last spoken prose
      // reply (for example, an approval explanation followed by a tool-only step) stays outside
      // the closed rollup.
      let tailCursor = run.length - 1;
      while (tailCursor >= 0) {
        const tailEntry = run[tailCursor];
        const isTrailingNonProse =
          tailEntry.type === "workRun" ||
          (tailEntry.type === "message" &&
            tailEntry.message.type === "message" &&
            tailEntry.message.message.trim().length === 0 &&
            entryWorkGroupCount(tailEntry) === 0);
        if (!isTrailingNonProse) break;
        tailCursor--;
      }
      const tailEntry = tailCursor >= 0 ? run[tailCursor] : undefined;
      const finalProseIndex =
        tailEntry?.type === "message" &&
        tailEntry.message.type === "message" &&
        tailEntry.message.message.trim().length > 0
          ? tailCursor
          : -1;

      const candidate = finalProseIndex >= 0 ? run.slice(0, finalProseIndex) : run;
      const candidateWorkGroups = candidate.reduce((sum, item) => sum + entryWorkGroupCount(item), 0);
      if (candidateWorkGroups >= ROLLUP_MIN_WORK_GROUPS) {
        out.push(makeTurnRollup(candidate, options.outputOf));
        if (finalProseIndex >= 0) out.push(...run.slice(finalProseIndex));
      } else {
        out.push(...run);
      }
    }

    i = j;
  }

  return out;
}

// Suffix appended to discard labels when the discarded changes include gadget creations, since
// reverting also deletes the created gadgets: " (deletes gadgets “A”, “B”)".
function describeCreatedWorkpieceDeletion(created: CreatedWorkpieceName[] | undefined): string {
  if (!created || created.length === 0) return "";
  const titles = created.map((c) => `“${c.title}”`);
  return ` (deletes ${titles.length === 1 ? "gadget" : "gadgets"} ${titles.join(", ")})`;
}

// Label for the per-turn discard-changes button.
function getDiscardLabel(
  isTrailing: boolean | undefined,
  createdWorkpieces?: CreatedWorkpieceName[],
): string {
  const base = isTrailing
    ? "Discard changes from this response"
    : "Discard changes from this response and later responses";
  return base + describeCreatedWorkpieceDeletion(createdWorkpieces);
}

function getSavedEditsDiscardLabel(
  isTrailing: boolean | undefined,
  createdWorkpieces?: CreatedWorkpieceName[],
): string {
  const base = isTrailing
    ? "Discard saved edits"
    : "Discard saved edits and later changes";
  return base + describeCreatedWorkpieceDeletion(createdWorkpieces);
}

function DiscardPendingChangesPopover({
  open,
  disabled,
  isDiscarding,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  disabled: boolean;
  isDiscarding: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        render={
          <button
            type="button"
            disabled={disabled}
            className="inline-flex h-[30px] cursor-pointer items-center justify-center rounded-md border border-kumo-fill bg-kumo-base px-2.5 text-[12px] font-medium leading-[18px] tracking-[-0.25px] text-kumo-default transition-colors enabled:hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring disabled:cursor-not-allowed disabled:opacity-40"
          >
            Discard…
          </button>
        }
      />
      <Popover.Content
        align="center"
        side="top"
        sideOffset={8}
        positionMethod="fixed"
        className="themed-floating-shadow !z-[1100] !w-[min(300px,calc(100vw-24px))] !min-w-0 overflow-hidden rounded-xl border border-kumo-line bg-kumo-base !p-0 !outline-none [&>:first-child]:hidden"
      >
        <div className="px-3.5 pb-2.5 pt-3">
          <Popover.Title className="text-[13px] font-medium leading-[18px] tracking-[-0.25px] text-kumo-default">
            Discard all pending changes?
          </Popover.Title>
          <p className="mt-0.5 text-[11.5px] leading-4 tracking-[-0.15px] text-kumo-subtle">
            Return to the last accepted version. Any gadgets or worktrees created by these
            changes will be permanently deleted. Pending changes can&apos;t be restored.
          </p>
          <p className="mt-2 border-t border-kumo-line pt-2 text-[11px] leading-[15px] tracking-[-0.1px] text-kumo-inactive">
            Use the <ArrowUUpLeft size={12} className="mx-0.5 inline-block align-[-2px]" aria-hidden="true" /><span className="sr-only">undo arrow</span> under any agent response to discard from that turn onward.
          </p>
        </div>
        <div className="flex items-center justify-end gap-0.5 border-t border-kumo-line px-2 py-1.5">
          <button
            type="button"
            disabled={isDiscarding}
            onClick={() => onOpenChange(false)}
            className="flex h-6 cursor-pointer items-center rounded-md px-2 text-[12px] font-medium tracking-[-0.15px] text-kumo-inactive transition-colors enabled:hover:bg-kumo-tint enabled:hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring disabled:cursor-not-allowed disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={disabled || isDiscarding}
            onClick={onConfirm}
            className="flex h-6 cursor-pointer items-center rounded-md px-2 text-[12px] font-medium tracking-[-0.15px] text-kumo-default transition-colors enabled:hover:bg-kumo-tint enabled:hover:text-kumo-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isDiscarding ? "Discarding..." : "Discard changes"}
          </button>
        </div>
      </Popover.Content>
    </Popover>
  );
}

// Collapse adjacent work rows; fold trailing work into the preceding assistant
// message so one turn reads as one tool/resource run.
function transcriptToolCalls(toolCalls: AiToolCall[]): AiToolCall[] {
  // Successful creations render as cards (see CreatedWorkpieceChatCard); failed calls retain
  // their error summary.
  return toolCalls.filter((tc) =>
    (tc.toolName !== "createGadget" && tc.toolName !== "createWorktree") ||
    tc.output === undefined || Boolean(tc.error));
}

/** The agent's answer streaming in: the key of the row it is drawn in, and what it has so far. */
export type StreamingAnswer = {
  key: string;
  chatId: number;
  author: AiChatAuthorInfo;
  text: string;
  reasoning: string;
  embeds?: ChatEmbeds;
};

export function buildChatDisplayEntries(
  messages: AiChatMessage[],
  changeStatus: ReadonlyMap<number, "pending" | "merged" | "reverted">,
  // Loaded compaction boundaries, oldest first.
  boundaries: readonly CompactionBoundary[] = [],
  outputOf?: ToolOutputResolver,
  // Answers this session watched stream in: the row key each stored one keeps, by sequence, and
  // the one streaming now.
  answers: {
    keys?: ReadonlyMap<number, string>;
    streaming?: StreamingAnswer;
    isAgentActive?: boolean;
    hasLiveWorkAfter?: boolean;
  } = {},
): ChatDisplayEntry[] {
  // Catalog changes are for the agent alone (see the "catalogChange" message).
  messages = messages.filter(msg => msg.type !== "catalogChange");
  const result: ChatDisplayEntry[] = [];
  let lastAgentAuthorId: string | null = null;
  const messageKey = (msg: AiChatMessage) =>
    answers.keys?.get(msg.sequence) ?? `msg-${msg.chatId}-${msg.sequence}`;

  // Where each boundary is announced. A cut is chosen to leave a working tail, so it lands some way
  // back from where the user typed `/compact` -- announcing it there would drop the acknowledgement
  // off screen. So a boundary is announced at the request that produced it: the `/compact` between
  // this cut and the next, since a later request can only produce a later cut. Compaction that ran
  // on its own has no request to announce at, and is announced at the cut.
  const requestFor = new Map<number, number>();
  boundaries.forEach((boundary, index) => {
    const until = boundaries[index + 1]?.to ?? Infinity;
    const request = messages.find(msg => msg.sequence >= boundary.to && msg.sequence < until &&
        msg.type === "slashCommand" && msg.request.id.builtin === true);
    if (request) requestFor.set(boundary.to, request.sequence);
  });

  // Where each cut was drawn, so the announcement can say how much of the thread survived it. Rows
  // rather than records, since rows are what the reader can count against.
  const rowsAtCut = new Map<number, number>();

  let nextBoundary = 0;
  const maybePushBoundaries = (sequence: number) => {
    while (nextBoundary < boundaries.length && boundaries[nextBoundary].to <= sequence) {
      const boundary = boundaries[nextBoundary++];
      rowsAtCut.set(boundary.to, result.length);
      // Announced at a request further down, so all that belongs here is the line showing where the
      // messages the agent still holds verbatim begin -- revealed only while the summary is open.
      result.push(requestFor.has(boundary.to)
        ? {type: "compactionCut", key: `cut-${boundary.to}`, boundary}
        : {type: "compactionBoundary", key: `compacted-${boundary.to}`, boundary});
    }
  };

  const maybePushModelChange = (msg: AiChatMessage) => {
    if (msg.type !== "message" || msg.author.type !== "agent" || isEmptyAssistantMessage(msg)) return;
    if (lastAgentAuthorId === null) {
      lastAgentAuthorId = msg.author.id;
      return;
    }
    if (msg.author.id === lastAgentAuthorId) return;
    lastAgentAuthorId = msg.author.id;
    result.push({
      type: "modelChange",
      key: `model-${msg.chatId}-${msg.sequence}`,
      author: msg.author,
      sequence: msg.sequence,
    });
  };

  const isVisibleSavedChangesMessage = (msg: AiChatMessage): msg is ChangeChatMessage =>
    msg.type === "changes" &&
    msg.author.type === "user" &&
    // A conversion boundary is the git-storage migration's bookkeeping, not a user action (see
    // AiChatMessageBody.conversionBoundary), so it never displays. Its content still reaches
    // the proposed-changes views, and the "Pending changes" banner's discard-all is the way to
    // discard it.
    msg.conversionBoundary !== true &&
    (changeStatus.get(msg.sequence) ?? "pending") === "pending";

  // Whether a "changes" message gets a row of its own, which ends the run of work before it.
  const startsOwnRow = (msg: AiChatMessage) =>
    appliedBlueprintMerges(msg).length > 0 || isVisibleSavedChangesMessage(msg);

  // Stop absorbing subsequent work messages when a compaction cut/boundary or agent model switch
  // lands at `nextMsg`, so the outer loop emits those dividers at their exact sequence.
  const endsRunBefore = (nextMsg: AiChatMessage) =>
    (nextBoundary < boundaries.length && boundaries[nextBoundary].to <= nextMsg.sequence) ||
    (nextMsg.type === "message" &&
      nextMsg.author.type === "agent" &&
      !isEmptyAssistantMessage(nextMsg) &&
      lastAgentAuthorId !== null &&
      nextMsg.author.id !== lastAgentAuthorId);

  const trackAgentAuthor = (absorbed: AiChatMessage) => {
    if (
      lastAgentAuthorId === null &&
      absorbed.type === "message" &&
      absorbed.author.type === "agent" &&
      !isEmptyAssistantMessage(absorbed)
    ) {
      lastAgentAuthorId = absorbed.author.id;
    }
  };

  for (let i = 0; i < messages.length; ) {
    const msg = messages[i];
    maybePushBoundaries(msg.sequence);
    maybePushModelChange(msg);

    if (msg.type === "slashCommand") {
      // A built-in command is handled by the Workshop itself, so it has no prompt to show and gets
      // no provider reply. What it leaves behind is its boundary, announced here. A request that
      // compacted nothing has no boundary and so shows nothing, which is what happened.
      if (msg.request.id.builtin === true) {
        const announced = boundaries.find(({to}) => requestFor.get(to) === msg.sequence);
        if (announced) {
          // Everything between the cut and here survived: the tail the agent kept reading verbatim.
          // The cut's own row does not count towards it.
          const atCut = rowsAtCut.get(announced.to);
          result.push({
            type: "compactionBoundary",
            key: `compacted-${announced.to}`,
            boundary: announced,
            requestedBy: msg.author,
            keptRows: atCut === undefined ? 0 : result.length - atCut - 1,
          });
        }
        i++;
        continue;
      }
      let next = messages[i + 1];
      if (next?.type === "message" && next.generatedBySlashCommandSequence === msg.sequence) {
        result.push({
          type: "message",
          key: `slash-${msg.chatId}-${msg.sequence}`,
          message: next,
          slashCommand: msg,
        });
        i += 2;
      } else {
        result.push({
          type: "message",
          key: `slash-${msg.chatId}-${msg.sequence}`,
          message: msg,
          slashCommand: msg,
        });
        i++;
      }
      continue;
    }

    if (msg.type === "changes") {
      const merges = appliedBlueprintMerges(msg);
      if (merges.length > 0) {
        result.push({
          type: "blueprintProposal",
          key: `blueprint-proposal-${msg.chatId}-${msg.sequence}`,
          message: msg,
          merges,
          status: changeStatus.get(msg.sequence) ?? "pending",
          agentFollowed: messages.slice(i + 1).some((later) => later.author.type === "agent"),
        });
      } else if (isVisibleSavedChangesMessage(msg)) {
        result.push({
          type: "savedChanges",
          key: `saved-changes-${msg.chatId}-${msg.sequence}`,
          message: msg,
        });
      }
      i++;
      continue;
    }

    if (isEmptyAssistantMessage(msg)) {
      i++;
      continue;
    }

    const initialWorkParts = getWorkOnlyMessageParts(msg, true, messageKey(msg));
    if (initialWorkParts) {
      const workParts: WorkMessageParts = {
        toolCalls: [...initialWorkParts.toolCalls],
        items: [...initialWorkParts.items],
        leadingThought: initialWorkParts.leadingThought,
        lastAgentMessageSequence: initialWorkParts.lastAgentMessageSequence,
        lastWorkSequence: initialWorkParts.lastWorkSequence,
        lastWorkTimestamp: initialWorkParts.lastWorkTimestamp,
      };
      let j = i + 1;
      while (j < messages.length) {
        const nextMsg = messages[j];
        if (endsRunBefore(nextMsg)) break;
        if (nextMsg.type === "changes") {
          if (startsOwnRow(nextMsg)) break;
          j++;
          continue;
        }
        const nextWorkParts = getWorkOnlyMessageParts(nextMsg, false, answers.keys?.get(nextMsg.sequence));
        if (!nextWorkParts) break;
        trackAgentAuthor(nextMsg);
        appendWorkParts(workParts, nextWorkParts);
        j++;
      }

      const key = `work-${msg.chatId}-${msg.sequence}`;
      result.push({
        type: "workRun",
        key,
        chatId: msg.chatId,
        firstSequence: msg.sequence,
        leadingThought: workParts.leadingThought,
        toolCalls: workParts.toolCalls,
        workItems: workParts.items,
        workSummary: hasWorkItems(workParts.items)
          ? summarizeWorkItems(workParts.items, outputOf, key)
          : null,
        lastMessageSequence: workParts.lastAgentMessageSequence ?? workParts.lastWorkSequence,
        lastWorkSequence: workParts.lastWorkSequence,
        lastMessageTimestamp: workParts.lastWorkTimestamp,
      });

      i = j;
      continue;
    }

    if (msg.type === "message" && msg.author.type !== "user") {
      const initialCalls = msg.toolCalls ? transcriptToolCalls(msg.toolCalls) : [];
      const workParts: WorkMessageParts = {
        toolCalls: msg.toolCalls ? [...msg.toolCalls] : [],
        items: initialCalls.map((call) => ({
          kind: "call" as const,
          key: stepKeyForCall(call.toolCallId),
          call,
        })),
        lastAgentMessageSequence: msg.sequence,
        lastWorkSequence: msg.sequence,
        lastWorkTimestamp: msg.timestamp,
      };
      let j = i + 1;
      if (workParts.toolCalls.length > 0) {
        while (j < messages.length) {
          const nextMsg = messages[j];
          if (endsRunBefore(nextMsg)) break;
          if (nextMsg.type === "changes") {
            if (startsOwnRow(nextMsg)) break;
            j++;
            continue;
          }
          const nextWorkParts = getWorkOnlyMessageParts(nextMsg, false, answers.keys?.get(nextMsg.sequence));
          if (!nextWorkParts) break;
          trackAgentAuthor(nextMsg);
          appendWorkParts(workParts, nextWorkParts);
          j++;
        }
      }

      if (workParts.toolCalls.length > 0 || workParts.items.length > 0) {
        const key = messageKey(msg);
        result.push({
          type: "message",
          key,
          message: msg,
          toolCalls: workParts.toolCalls,
          workItems: workParts.items,
          workSummary: hasWorkItems(workParts.items)
            ? summarizeWorkItems(workParts.items, outputOf, `${key}:work`)
            : null,
          lastMessageSequence: workParts.lastAgentMessageSequence ?? msg.sequence,
          lastWorkSequence: workParts.lastWorkSequence,
        });
        i = j;
        continue;
      }
    }

    result.push({
      type: "message",
      key: messageKey(msg),
      message: msg,
    });
    i++;
  }

  // Drawn as the message it will become, after the model-change row that message will get.
  if (answers.streaming) {
    const {key, chatId, author, text, reasoning, embeds} = answers.streaming;
    const message: AiChatMessage = {
      type: "message",
      chatId,
      // Not stored, so no sequence or time. NaN matches nothing the row looks up by sequence, and
      // the row shows a time only beside the actions of a finished turn.
      sequence: NaN,
      timestamp: new Date(),
      author,
      message: text,
      reasoning,
      embeds,
    };
    maybePushModelChange(message);
    result.push({type: "message", key, message, streaming: true});
  }

  return rollUpDisplayEntries(result, {
    isAgentActive: answers.isAgentActive,
    hasLiveWorkAfter: answers.hasLiveWorkAfter,
    outputOf,
  });
}

// Transcript spacing helpers.

/** Who sent `entry`, if it is a user's message. */
function userMessageAuthor(entry: ChatDisplayEntry | undefined): AiChatAuthorInfo | null {
  if (entry?.type !== "message") return null;
  const msg = entry.message;
  return msg.type === "slashCommand" || (msg.type === "message" && msg.author.type === "user")
    ? msg.author
    : null;
}

function isUserMessageEntry(entry: ChatDisplayEntry): boolean {
  return userMessageAuthor(entry) !== null;
}

// Consecutive messages from one user read as one group, as in any chat app: a small gap between
// them, and their name and time once, under the last.
function continuesUserGroup(
  prev: ChatDisplayEntry | undefined,
  curr: ChatDisplayEntry | undefined,
): boolean {
  const author = userMessageAuthor(prev);
  return author !== null && author.id === userMessageAuthor(curr)?.id;
}

// How close to the top of the transcript pulls in the previous page. Roughly a screenful of slack,
// so the messages are there by the time the user scrolls to them.
const EARLIER_PAGE_PREFETCH_PX = 600;

function isPureWorkRowEntry(entry: ChatDisplayEntry): boolean {
  if (entry.type === "workRun" || entry.type === "turnRollup") return true;
  if (entry.type === "modelChange" || entry.type === "compactionBoundary" ||
      entry.type === "compactionCut") return false;
  const m = entry.message;
  return (
    m.type === "action" ||
    m.type === "useGadget" ||
    m.type === "agentCallback" ||
    m.type === "merge" ||
    m.type === "revert"
  );
}

// Assistant messages with grouped work visually end in work rows.
function entryEndsInWorkRow(entry: ChatDisplayEntry): boolean {
  if (isPureWorkRowEntry(entry)) return true;
  if (entry.type !== "message") return false;
  return entry.workSummary !== undefined && entry.workSummary !== null;
}

function entryStartsWithWorkRow(entry: ChatDisplayEntry): boolean {
  if (isPureWorkRowEntry(entry)) return true;
  if (entry.type !== "message") return false;
  const m = entry.message;
  return (
    m.type === "message" &&
    m.author.type !== "user" &&
    !m.message &&
    entry.workSummary !== undefined &&
    entry.workSummary !== null
  );
}

function rhythmTopClass(
  prev: ChatDisplayEntry | null,
  curr: ChatDisplayEntry,
): string {
  if (!prev) return "";
  if (curr.type === "modelChange") return "mt-4";
  if (prev.type === "modelChange") return "mt-2";
  if (continuesUserGroup(prev, curr)) return "mt-2";
  if (isUserMessageEntry(prev) || isUserMessageEntry(curr)) return "mt-5";
  if (entryEndsInWorkRow(prev) && entryStartsWithWorkRow(curr)) return "mt-2";
  return "mt-4";
}

export function computeMessageStates(messages: AiChatMessage[]): MessageState {
  const changeStatus = new Map<number, "pending" | "merged" | "reverted">();
  const mergeTimestamps = new Map<number, Date>();
  const revertTimestamps = new Map<number, Date>();

  // Sequences of the changes still proposed as we scan
  let pending: number[] = [];

  for (let msg of messages) {
    if (msg.type === "changes") {
      pending.push(msg.sequence);
      changeStatus.set(msg.sequence, "pending");
    } else if (msg.type === "merge") {
      // Mark changes as merged and drop from active set
      while (pending.length > 0 && pending[0] <= msg.mergeThrough) {
        changeStatus.set(pending.shift()!, "merged");
      }
      // Find timestamp for the merged-through message
      const refMsg = messages.find((m) => m.sequence === msg.mergeThrough);
      if (refMsg) {
        mergeTimestamps.set(msg.sequence, refMsg.timestamp);
      }
    } else if (msg.type === "revert") {
      // Mark changes as reverted and drop from active set
      while (pending.length > 0 && pending[pending.length - 1] >= msg.revertFrom) {
        changeStatus.set(pending.pop()!, "reverted");
      }
      // Find timestamp for the reverted-from message
      const refMsg = messages.find((m) => m.sequence === msg.revertFrom);
      if (refMsg) {
        revertTimestamps.set(msg.sequence, refMsg.timestamp);
      }
    }
  }

  return { changeStatus, mergeTimestamps, revertTimestamps };
}

/**
 * The durable part of a chat's uncommitted code state (see ChatCodeChanges): the current
 * epoch's non-reverted "changes" messages composed into one change, each gadget's from its last
 * pin declaration on (see composeEpochChanges), plus the generation revision
 * their watermarks reach. `codeBase` is the chat's current ChatCodeBase; only messages at or
 * after its `epoch` participate ("at" matters for a migrated chat, whose epoch points at its own
 * conversionBoundary changes message) -- accepting changes resets the chat's code base, so
 * earlier epochs' changes are composed over pins that no longer exist. Keying the cutoff on the
 * metadata's epoch rather than on loaded merge messages keeps this consistent with the pin set
 * the code view reads from the same metadata.
 *
 * The oldest loaded compaction boundary stands in for the pages before it -- its proposedChange
 * blob, which the server refolds whenever a revert reaches across the boundary -- and drops out
 * once those pages load, since their own "changes" messages then count the same edits. The blob
 * covers sequences up to `to - 1`, so an epoch past that excludes it like any other pre-epoch
 * content.
 */
export function computeChatEpochChanges(
  messages: AiChatMessage[],
  compacted?: CompactionBoundary,
  codeBase?: ChatCodeBase,
): { epochChange?: CodeChange; rowsThrough: number } {
  const { changeStatus } = computeMessageStates(messages);
  const epoch = codeBase?.epoch;
  const generation = codeBase?.generation ?? 0;
  let seed: CodeChange | undefined;
  let rowsThrough = 0;

  if (compacted && (messages.length === 0 || messages[0].sequence >= compacted.to) &&
      (epoch === undefined || compacted.to - 1 >= epoch)) {
    seed = compacted.proposedChange;
  }

  const batches = messages.filter((msg): msg is ChangeChatMessage =>
    msg.type === "changes" && (epoch === undefined || msg.sequence >= epoch) &&
    changeStatus.get(msg.sequence) !== "reverted");
  for (const msg of batches) {
    // Revisions restart per generation, so only the current generation's watermarks position
    // the live-row cursor (an older generation's rows were retired by its closing bump).
    if (msg.watermark !== undefined && msg.watermark.changesGeneration === generation) {
      rowsThrough = Math.max(rowsThrough, msg.watermark.throughRevision);
    }
  }

  return { epochChange: composeEpochChanges(batches, seed), rowsThrough };
}

// The agent that last spoke in the chat: the author of the most recent agent message or agent error.
// A steer was addressed to a running agent, so it never means the chat went on without one.
function inferChatAgentFromMessages(messages: AiChatMessage[]): AiChatAuthorInfo | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.type === "error") {
      if (msg.author.type === "agent") {
        return msg.author;
      }
      continue;
    }

    if (msg.type === "message" && !msg.steered) {
      return msg.author.type === "agent" ? msg.author : null;
    }
  }

  return null;
}

function fallbackToStoredModelSelection(
  userId: string | undefined,
  modelId: string | null,
  availableModels: AiChatAuthorInfo[],
): string | null {
  if (modelId !== null || availableModels.length > 0) {
    return modelId;
  }

  return getStoredSelectedModel(userId, availableModels);
}

interface ChatInterfaceProps {
  workspaceId: string | undefined;
  overseer: RpcStub<Overseer>;
  // True once the workspace has read restricted data (WorkspaceMetadata.containsRestrictedData),
  // which does not permit a chat in Auto.
  restricted?: boolean;
  // True for a collaborator who may not change a chat's mode (Overseer.setChatMode() refuses the
  // "use" role), who is shown it read-only.
  modeReadOnly?: boolean;
  // Whether the user owns the workspace: only an owner who is a deployment admin is offered the
  // admin connection.
  ownsWorkspace?: boolean;
  selectedChatId: number | null;
  // The chat whose code the host's code view shows, when that isn't the selected chat: the
  // Workshop shows a spawned agent's chat over the chat the user works in, whose code it keeps
  // showing. The reports below marked "the code chat's" follow it. Defaults to `selectedChatId`.
  codeChatId?: number | null;
  // The chat Back returns to (by calling `onNavigateToChat(null)`) when that isn't the list: the
  // chat a spawned agent's chat is shown over. Only names it.
  returnChatId?: number | null;
  onNavigateToChat: (
    chatId: number | null,
    options?: { replace?: boolean },
  ) => void;
  // The code chat's code-branch snapshot (see ChatCodeChanges): its code base and the
  // current epoch's recorded changes, delivered together so the code view always layers a
  // consistent pair.
  onChatChangesChange?: (changes: ChatCodeChanges | undefined) => void;
  // The code chat's live (unmaterialized) change rows, delivered separately from the durable
  // snapshot so per-keystroke row arrivals don't churn it (see ChatLiveChangeRows).
  onLiveRowsChange?: (rows: ChatLiveChangeRows | undefined) => void;
  // The code chat's live edit-preview stream, stable per chat like the row stream (see
  // ChatLiveEditPreviews).
  onLiveEditPreviewsChange?: (previews: ChatLiveEditPreviews | undefined) => void;
  // The file the code chat's agent is editing.
  onStreamingActiveFileChange?: (chatId: number, file: ActiveFileTarget | null | undefined) => void;
  // The selected chat's uncommitted content, which accepting its changes first checks for merge
  // conflicts nobody resolved. Without it the changes are accepted unchecked.
  chatContent?: ChatContentReader;
  pendingConsoleLogCount: number;
  consoleLogPreview: string;
  consoleLogSeverity: "error" | "warn" | "info";
  onConsumeConsoleLogs: () => string;
  onDiscardConsoleLogs: () => void;
  onChatCountChange?: (count: number, hasChatZero: boolean) => void;
  // Reports the workspace's chats once they have loaded, and again whenever any changes.
  onChatListChange?: (chats: readonly AiChatMetadata[]) => void;
  // Whether the code chat's agent is running; with no code chat, whether any chat's is.
  onAgentActiveChange?: (chatId: number | null, isActive: boolean) => void;
  // Shared with the Activity pane, which is the other surface that changes these rules. Rules
  // are not subscribable (listAutoApprovedActionKinds is a one-shot read), so without this a
  // rule changed there would stay stale here until the chat remounts.
  autoApproval?: AutoApprovalChannel;
  // Opens the Activity pane, which is where a standing auto-approval rule is turned off again.
  onViewActivity?: (view: ActivityView) => void;
  // The previews offered of what has changes waiting, and what opens one beside the chat.
  connectionPreviews?: { offered: readonly ConnectionPreview[]; onOpen: (preview: ConnectionPreview) => void };
  sidebarMode?: boolean;
  sidebarWidth?: number;
  onSidebarResize?: (width: number) => void;
  renderExtraTab?: () => React.ReactNode;
  // The workpieces any chat proposes changes to (see AiChatMetadata.proposedChangeWorkpieces).
  onAnyChatProposedChangesChange?: (workpieceIds: readonly WorkpieceId[]) => void;
  // The chats with requests or code changes waiting to be accepted, for the Activity page's
  // review tab.
  onChatsWithChangesChange?: (chats: readonly ChatWithChanges[]) => void;
  // The gadgets that run on the selected chat's branch (empty when none is selected or none
  // does); see AiChatMetadata.branchGadgets, which include those it proposes changes to.
  onSelectedChatProposedChangesChange?: (workpieceIds: readonly WorkpieceId[]) => void;
  // Whether the selected chat is forked, as the backend rules it: in Fork, or with anything to
  // accept. What is opened for a forked chat runs on its branch.
  onSelectedChatForkedChange?: (forked: boolean) => void;
  constrainChatWidth?: boolean;
  // Opens a workpiece the transcript offers (a created gadget's app, a created worktree's code).
  onOpenGadget: (workpieceId: WorkpieceId) => void;
  // Opens a workpiece's code, for the pending changes listing what the chat changed.
  onOpenWorkpieceCode: (workpieceId: WorkpieceId) => void;
  // The workspace's workpiece by id, for surfaces that only know the id.
  workpieceOf: (workpieceId: WorkpieceId) => WorkpieceSummary | undefined;
  // What the workspace pane is showing, which the composers offer to send as the message's focus.
  paneFocus?: PaneFocus;
  // The last focus offer either pane has made, shown or not, which a message sent turns down too.
  latestFocusOffer?: number;
  // Opens a sent message's focus: its gadget and, if it has one, the spot within it.
  onOpenFocus: (focus: TitledFocus) => void;

  // The output format a workpiece was built as, so a created-app card can name and draw it as the
  // Document (or whatever) it is rather than a generic app.
  outputOfWorkpiece: (gadgetId: WorkpieceId) => BlueprintOutput | undefined;
}

// Whether a chat proposes changes the client can act on: the server delivers the touched
// workpieces (see AiChatMetadata.proposedChangeWorkpieces -- a worktree the chat only created
// and read is not among them), so the pending-changes affordances key off this.
function chatHasProposedChanges(meta: AiChatMetadata): boolean {
  return (meta.proposedChangeWorkpieces?.length ?? 0) > 0;
}

// Bucket a chat's lastActive into a time grouping for the chat list.
type ChatTimeBucket = "today" | "yesterday" | "thisWeek" | "earlier";

const CHAT_TIME_BUCKET_LABELS: Record<ChatTimeBucket, string> = {
  today: "Today",
  yesterday: "Yesterday",
  thisWeek: "Earlier this week",
  earlier: "Earlier",
};
const CHAT_TIME_BUCKET_ORDER: ChatTimeBucket[] = [
  "today",
  "yesterday",
  "thisWeek",
  "earlier",
];

function startOfDay(d: Date): Date {
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  return out;
}

function getChatTimeBucket(date: Date, now: Date): ChatTimeBucket {
  const diffDays = Math.round(
    (startOfDay(now).getTime() - startOfDay(date).getTime()) / 86_400_000,
  );
  if (diffDays <= 0) return "today";
  if (diffDays === 1) return "yesterday";
  if (diffDays < 7) return "thisWeek";
  return "earlier";
}

// Format a chat's lastActive for display in a row, given its bucket. Buckets
// own the "date" half of the label (via the section header), so rows only show
// what the header doesn't.
function formatChatRowTime(date: Date, bucket: ChatTimeBucket, now: Date): string {
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (bucket === "today" || bucket === "yesterday") {
    return time;
  }
  if (bucket === "thisWeek") {
    const day = date.toLocaleDateString([], { weekday: "short" });
    return `${day} ${time}`;
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(
    [],
    sameYear
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" },
  );
}

/** A compaction checkpoint reported with a history page. */
export type CompactionBoundary = NonNullable<AiChatHistoryPage["compacted"]>;

// Client-side cache for chats and messages (survives reconnects)
interface ChatCache {
  chats: Map<number, AiChatMetadata>;
  messages: Map<number, AiChatMessage[]>;
  // Compaction boundaries seen so far for each chat, oldest first. Every loaded page contributes
  // one, so a thread compacted several times shows a marker at each cut.
  compacted: Map<number, CompactionBoundary[]>;
  actionMessages: Map<number, Map<string, { chatId: number; sequence: number }>>;
  activityTitles: Map<number, Map<string, string>>;
  loadedHistoryChats: Set<number>;
  lastMessageTimestamp: Date | null;
}

type ProvisionalToolCallState = {
  toolCallId: string;
  toolName: AiToolCall["toolName"] | null;
  // Human-readable target (e.g. filename) once known from the streaming input.
  target?: string;
  // For createGadget: what it is producing, once the server has resolved the blueprint. Tool inputs
  // aren't streamed, so this is the only way the row can name a Doc while it is still being made.
  outputFormat?: BlueprintOutput;
  code: string;
  output: string;
  finished: boolean;
};

type ProvisionalChatState = {
  text: string;
  embeds?: ChatEmbeds;
  reasoning: string;
  // The React key of the row the streamed text and reasoning are drawn in, minted when they start.
  // The stored message keeps it (see answerKeysRef), so the views in it keep running.
  answerKey: string | undefined;
  // The turn is summarizing older context and can't produce output until it finishes.
  compacting: boolean;
  toolCalls: ProvisionalToolCallState[];
  toolCallsById: Map<string, ProvisionalToolCallState>;
  activeEditingFile: ActiveFileTarget | null | undefined;
};

function createProvisionalChatState(): ProvisionalChatState {
  return {
    text: "",
    reasoning: "",
    answerKey: undefined,
    compacting: false,
    toolCalls: [],
    toolCallsById: new Map(),
    activeEditingFile: undefined,
  };
}

function clearProvisionalTextState(state: ProvisionalChatState) {
  state.text = "";
  state.embeds = undefined;
  state.reasoning = "";
  state.answerKey = undefined;
  state.toolCalls = [];
  state.toolCallsById.clear();
  // Note: This function only clears chat streaming state, not the active-file marker. Chat
  // streaming is reset when a message arrives (once per step); the active-file marker is reset
  // when the finalized changes arrive (at the end of a turn). (Streaming *code* needs no
  // provisional state at all: agent edits arrive as durable change rows via changeApplied.)
}

function clearProvisionalCodeState(state: ProvisionalChatState) {
  state.activeEditingFile = undefined;
}

function isProvisionalChatStateEmpty(state: ProvisionalChatState) {
  return (
    state.text === "" &&
    state.reasoning === "" &&
    !state.compacting &&
    state.toolCalls.length === 0 &&
    state.activeEditingFile === undefined
  );
}

function getOrCreateProvisionalToolCall(
  state: ProvisionalChatState,
  toolCallId: string,
  toolName: AiToolCall["toolName"] | null,
) {
  let toolCall = state.toolCallsById.get(toolCallId);
  if (toolCall) {
    if (toolName !== null) {
      toolCall.toolName = toolName;
    }
    return toolCall;
  }

  toolCall = {
    toolCallId,
    toolName,
    code: "",
    output: "",
    finished: false,
  };
  state.toolCallsById.set(toolCallId, toolCall);
  state.toolCalls.push(toolCall);
  return toolCall;
}

function ChatInterface({
  workspaceId,
  overseer,
  restricted,
  modeReadOnly,
  ownsWorkspace = false,
  selectedChatId,
  codeChatId: codeChatIdProp,
  returnChatId,
  onNavigateToChat,
  onChatChangesChange,
  onLiveRowsChange,
  onLiveEditPreviewsChange,
  onStreamingActiveFileChange,
  chatContent,
  pendingConsoleLogCount,
  consoleLogPreview,
  consoleLogSeverity,
  onConsumeConsoleLogs,
  onDiscardConsoleLogs,
  onChatCountChange,
  onChatListChange,
  onAgentActiveChange,
  autoApproval,
  onViewActivity,
  connectionPreviews,
  sidebarMode,
  sidebarWidth = 280,
  onSidebarResize,
  renderExtraTab,
  onAnyChatProposedChangesChange,
  onChatsWithChangesChange,
  onSelectedChatProposedChangesChange,
  onSelectedChatForkedChange,
  constrainChatWidth,
  onOpenGadget,
  onOpenWorkpieceCode,
  workpieceOf,
  outputOfWorkpiece,
  paneFocus,
  latestFocusOffer,
  onOpenFocus,
}: ChatInterfaceProps) {
  // The focus offer a sent message already had, with its chip or without. Kept here rather than in
  // a composer, because a new chat's first message opens the chat, whose composer is another one.
  // An earlier offer is spent with it: closing a preview shows the gadget's again.
  const [usedFocusOffer, setUsedFocusOffer] = useState<number | null>(null);
  const unusedPaneFocus = paneFocus && usedFocusOffer !== null && paneFocus.offerId <= usedFocusOffer
    ? undefined : paneFocus;
  // Offers only count up, and sends in two chats can finish out of order.
  const onFocusOfferUsed = (offerId: number) =>
    setUsedFocusOffer((used) => used !== null && used > offerId ? used : offerId);
  // Persistent cache that survives reconnects
  const toasts = useKumoToastManager();
  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi();
  // Whose remembered models to show: nobody's until the server has confirmed who is signed in.
  const userId = isCurrentUserConfirmed ? currentUser?.id : undefined;
  // Read through a ref so that the chat subscription is not restarted when only this changes.
  const authenticatedApiRef = useRef(authenticatedApi);
  authenticatedApiRef.current = authenticatedApi;
  const unread = useUnreadState();
  const getOverseer = useCallback(() => overseer, [overseer]);
  const cacheRef = useRef<ChatCache>({
    chats: new Map(),
    messages: new Map(),
    compacted: new Map(),
    actionMessages: new Map(),
    activityTitles: new Map(),
    loadedHistoryChats: new Set(),
    lastMessageTimestamp: null,
  });
  const provisionalRef = useRef<Map<number, ProvisionalChatState>>(new Map());
  // By chat, the React key each stored answer this session watched stream in keeps, by the answer's
  // sequence. Entries live as long as the page: a row whose key changed would remount its views.
  const answerKeysRef = useRef<Map<number, Map<number, string>>>(new Map());
  const nextAnswerKeyRef = useRef(0);
  // Per-chat buffers of live (unmaterialized) change rows (see ChatLiveChangeRows), fed by
  // changeApplied, pruned by materialization watermarks and generation bumps.
  const chatChangeRowsRef = useRef<Map<number, ChatChangeRowBuffer>>(new Map());
  // Live-row subscribers by chat, notified synchronously from changeApplied (before any pruning;
  // see ChatLiveChangeRows.subscribe).
  const chatChangeRowListenersRef =
      useRef<Map<number, Set<(row: ChatChangeRow) => void>>>(new Map());
  // Per-chat streaming edit previews (retained for subscribe-time replay; see
  // StreamingEditPreview) and their event subscribers, fed synchronously from stream events.
  const editPreviewsRef = useRef<Map<number, StreamingEditPreview>>(new Map());
  const editPreviewListenersRef =
      useRef<Map<number, Set<(event: EditPreviewEvent) => void>>>(new Map());
  // Last server-instance generation seen (survives reconnects). Used to detect a full DO restart,
  // in which case in-flight provisional streams were lost and must be discarded. See
  // AiChatSubscriber.streamGeneration.
  const lastStreamGenerationRef = useRef<number | undefined>(undefined);

  // UI state
  const [_isSubscribed, setIsSubscribed] = useState(false);
  const [chatListReady, setChatListReady] = useState(false);
  // Out-of-credits modal (free-tier limit reached). `usageModalShownFor` tracks the error sequence
  // we've already auto-opened for, so dismissing it doesn't immediately reopen.
  const [usageModalOpen, setUsageModalOpen] = useState(false);
  const usageModalShownForRef = useRef<number | null>(null);
  const [listTab, setListTab] = useState<ChatListTab>("chats");
  // Agents the user opened in the list. Keyed by AgentSummary.key; an agent that stops existing
  // simply stops being looked up.
  const [openAgents, setOpenAgents] = useState<ReadonlySet<string>>(new Set());
  // The agent whose runs the detail pane shows, with the chat that was selected when it opened.
  // Held by key rather than index so an agent that stops existing (its last run deleted) simply
  // stops being found; `overChatId` is what lets the route take the pane back (see below).
  const [agentScreen, setAgentScreen] =
    useState<{ key: string; overChatId: number | null } | null>(null);
  const [chatListVersion, setChatListVersion] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  // Fetching the page before the selected chat's compaction boundary.
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [updateCounter, setUpdateCounter] = useState(0); // Force re-render when cache updates
  // Each chat's count of change-affecting events (a "changes" or "revert" message, a loaded page).
  // Kept per chat so that one chat's events don't resend another's unchanged code snapshot, which
  // the editor would take as new code and reload a draft's preview for.
  const changesVersionsRef = useRef(new Map<number, number>());
  const [, setChangesVersionTick] = useState(0);
  // Reads only refs and a state setter, so the subscriber's first-render copy stays current.
  const bumpChangesVersion = (chatId: number) => {
    changesVersionsRef.current.set(chatId, (changesVersionsRef.current.get(chatId) ?? 0) + 1);
    setChangesVersionTick((prev) => prev + 1);
  };
  // Rows live in refs (chatChangeRowsRef); this state only forces re-renders of their readers (the
  // draft banner) as rows arrive or get pruned. Subscribed consumers are fed synchronously and
  // don't depend on it (see ChatLiveChangeRows).
  const [_liveRowsVersion, setLiveRowsVersion] = useState(0);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const [renamingChatId, setRenamingChatId] = useState<number | null>(null);
  const renamingChatIdRef = useRef<number | null>(null);
  const [renamingInput, setRenamingInput] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{
    id: number;
    title: string;
  } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [discardChangesTarget, setDiscardChangesTarget] = useState<{
    chatId: number;
  } | null>(null);
  const [discardingChangesChatIds, setDiscardingChangesChatIds] = useState(
    () => new Set<number>(),
  );
  // Chat whose accept came back "stale" (mainline advanced past its pins), awaiting the user's
  // decision in the update-from-mainline dialog.
  const [staleAcceptChatId, setStaleAcceptChatId] = useState<number | null>(null);
  const [isUpdatingFromMainline, setIsUpdatingFromMainline] = useState(false);
  // The conflict markers that held up an accept of the selected chat's changes, awaiting the
  // user's decision in the unresolved-conflicts dialog, with the accept's bound, taken when the
  // user clicked (see handleMergeChanges).
  const [unresolvedConflicts, setUnresolvedConflicts] = useState<{
    conflicts: UnresolvedConflict[];
    through: number;
  } | null>(null);

  const [expandedToolCalls, setExpandedToolCalls] = useState<Set<string>>(
    new Set(),
  );
  const [showThinkingTraces, setShowThinkingTraces] = useState(
    () => getStoredShowThinkingTraces(),
  );
  const [expandedActions, setExpandedActions] = useState<Set<number>>(
    new Set(),
  );
  const [expandedErrors, setExpandedErrors] = useState<Set<string>>(new Set());
  const [expandedCompactions, setExpandedCompactions] = useState<Set<number>>(new Set());
  const [processingActions, setProcessingActions] = useState<Set<number>>(
    new Set(),
  );
  // Connection-request (agent requestConnection) accept flow. When set, the GatekeeperModal opens
  // pre-seeded with the agent's vendor/resource; on creation we finalize acceptConnectionRequest.
  const [connectionAccept, setConnectionAccept] = useState<{
    requestId: string;
    /** Where the request's card is: the modal outlives a switch to another chat. */
    card: { chatId: number; sequence: number };
    vendorId: string;
    resourceUrl?: string;
    resourceUrlPattern?: string;
    resourceTypeId?: string;
  } | null>(null);
  // The request being set up as it is now, for a denial to close its modal. Creation instead takes
  // the request it was clicked for, which the modal may have moved on from by the time it lands.
  const connectionAcceptRef = useRef<typeof connectionAccept>(null);
  connectionAcceptRef.current = connectionAccept;
  const [processingConnections, setProcessingConnections] = useState<Set<string>>(
    new Set(),
  );
  const deferConnectionAccept = useDeferredConnectionAccept(overseer, {
    onStart: (requestId) => setProcessingConnections((prev) => new Set(prev).add(requestId)),
    onSettled: (requestId) => setProcessingConnections((prev) => {
      const next = new Set(prev);
      next.delete(requestId);
      return next;
    }),
    onError: (err) => {
      console.error("Failed to finalize connection after the workspace reconnected:", err);
      toasts.add({
        title: "Failed to add connection",
        description: rpcFailureDescription(err),
        variant: "error",
      });
    },
  });
  // Starts on what this browser last saw, so a new chat's selector doesn't wait on the server.
  const [availableModels, setAvailableModels] = useState<AiChatAuthorInfo[]>(() => getCachedModels(userId));
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [sidebarActiveTab, setSidebarActiveTab] = useState<
    "chat" | "connections"
  >("chat");
  const [isSidebarResizing, setIsSidebarResizing] = useState(false);

  // Sidebar resize handling.
  //
  // We use Pointer Events with setPointerCapture rather than global mousemove/
  // mouseup listeners. The gadget runs in an iframe; if the user drags the
  // resize handle and the cursor crosses into the iframe, the iframe captures
  // mouse events and the parent window never receives mouseup. The drag would
  // then "stick" to the cursor even after release. Pointer capture routes all
  // pointermove/pointerup events to the handle until release, regardless of
  // what's under the cursor — including iframes.
  const handleSidebarPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setIsSidebarResizing(true);
    },
    [],
  );
  const handleSidebarPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const newWidth = Math.max(200, Math.min(500, e.clientX));
      onSidebarResize?.(newWidth);
    },
    [onSidebarResize],
  );
  const handleSidebarPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setIsSidebarResizing(false);
    },
    [],
  );

  const indexActionMessage = (msg: AiChatMessage) => {
    if (msg.type !== "action") return;
    let locations = cacheRef.current.actionMessages.get(msg.actionId);
    if (!locations) {
      locations = new Map();
      cacheRef.current.actionMessages.set(msg.actionId, locations);
    }
    locations.set(`${msg.chatId}:${msg.sequence}`, {
      chatId: msg.chatId,
      sequence: msg.sequence,
    });
  };

  const removeChatFromActionMessageIndex = (chatId: number) => {
    for (const [actionId, locations] of cacheRef.current.actionMessages) {
      for (const [key, location] of locations) {
        if (location.chatId === chatId) locations.delete(key);
      }
      if (locations.size === 0) cacheRef.current.actionMessages.delete(actionId);
    }
  };

  // Fold one history page into the cache. Messages are stored at their sequence index, so filling
  // in an older page and re-receiving a message the subscription already delivered are both
  // harmless. The page's boundary joins the ones already known, keyed by its cut so the same page
  // fetched twice contributes one marker.
  const cacheHistoryPage = (chatId: number, page: AiChatHistoryPage) => {
    let messages = cacheRef.current.messages.get(chatId);
    if (!messages) {
      messages = [];
      cacheRef.current.messages.set(chatId, messages);
    }

    for (const msg of page.messages) {
      messages[msg.sequence] = msg;
      indexActionMessage(msg);
    }

    if (page.compacted) {
      let boundaries = cacheRef.current.compacted.get(chatId) ?? [];
      cacheRef.current.compacted.set(chatId, [
        ...boundaries.filter(({to}) => to !== page.compacted!.to), page.compacted,
      ].toSorted((a, b) => a.to - b.to));
    }
    cacheRef.current.loadedHistoryChats.add(chatId);
    if (page.activityTitles) {
      let titles = cacheRef.current.activityTitles.get(chatId);
      if (!titles) {
        titles = new Map();
        cacheRef.current.activityTitles.set(chatId, titles);
      }
      for (const [key, title] of Object.entries(page.activityTitles)) {
        titles.set(key, title);
      }
    }
  };

  // Held in a ref for the same reason as `refreshBoundaryRef` below: the subscriber outlives the
  // render that created it, and the toast manager is a fresh object each render.
  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;

  // Chats whose oldest loaded boundary a revert reached past. The server refolded that boundary's
  // proposed changes, so the code view waits for its page to be refetched: the revert's generation
  // bump would otherwise rebuild the chat's content on the old blob, and the OT client rebuilds
  // only on a generation change. A failed refetch keeps the hold until the next subscription.
  const staleBoundaryChatsRef = useRef(new Set<number>());

  // Refetches the page carrying one of a loaded chat's boundaries: the newest page, or the one
  // before `beforeSequence`, and resolves whether it loaded. Held in a ref because the chat
  // subscriber is constructed once, while `overseer` and `cacheHistoryPage` are recreated each
  // render.
  const refreshBoundaryRef =
    useRef<(chatId: number, beforeSequence?: number) => Promise<boolean>>(async () => false);
  refreshBoundaryRef.current = async (chatId: number, beforeSequence?: number) => {
    try {
      cacheHistoryPage(chatId, await overseer.getChatHistory(chatId, beforeSequence));
      forceUpdate();
      return true;
    } catch (err) {
      reportIssue("chat.compaction-boundary-refresh", err, {handled: true});
      return false;
    }
  };

  // Refetches a stale chat's oldest boundary, then releases its code view. The page before
  // `to + 1` is the one message at that boundary, so the server returns exactly that checkpoint.
  // Reads only refs and a state setter, so the subscriber's first-render copy stays current.
  const refreshStaleBoundary = async (chatId: number) => {
    let oldest = cacheRef.current.compacted.get(chatId)?.[0];
    if (oldest === undefined || await refreshBoundaryRef.current(chatId, oldest.to + 1)) {
      staleBoundaryChatsRef.current.delete(chatId);
      bumpChangesVersion(chatId);
    }
  };

  // Apply page-level cursor + user-select only while a resize is in progress.
  useEffect(() => {
    if (!isSidebarResizing) return;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [isSidebarResizing]);

  // Refs for accessing current values in subscriber callbacks
  const selectedChatIdRef = useRef<number | null>(null);
  const codeChatId = codeChatIdProp === undefined ? selectedChatId : codeChatIdProp;
  const codeChatIdRef = useRef(codeChatId);
  codeChatIdRef.current = codeChatId;
  const onNavigateToChatRef = useRef(onNavigateToChat);
  onNavigateToChatRef.current = onNavigateToChat;

  // Subscription stub (wrapped in object for useState)
  const subscriptionRef = useRef<RpcStub<{}> | null>(null);

  // Ref for auto-scrolling messages
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const isScrolledToBottomRef = useRef(true);

  // Where the chat list was scrolled to. Without the sidebar, opening a thread replaces the list,
  // so the list starts from this when the user comes back.
  const chatListScrollTopRef = useRef(0);
  const restoreChatListScroll = useCallback((el: HTMLDivElement | null) => {
    if (el) el.scrollTop = chatListScrollTopRef.current;
  }, []);

  const scrollMessagesToBottom = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "auto" });
  }, []);
  // A view grows after it renders, once its frame reports its height, and a list that was at the
  // bottom has to stay there.
  const keepAtBottom = useCallback(() => {
    if (isScrolledToBottomRef.current) scrollMessagesToBottom();
  }, [scrollMessagesToBottom]);

  // Force a re-render when cache is updated
  const forceUpdate = () => setUpdateCounter((prev) => prev + 1);
  const bumpChatListVersion = () => setChatListVersion((prev) => prev + 1);

  // Batched version of forceUpdate for high-frequency stream events.
  // Coalesces multiple updates within a single animation frame.
  const pendingUpdateRef = useRef(false);
  const scheduleUpdate = () => {
    if (!pendingUpdateRef.current) {
      pendingUpdateRef.current = true;
      requestAnimationFrame(() => {
        pendingUpdateRef.current = false;
        forceUpdate();
      });
    }
  };

  // Get sorted list of chats from cache
  const chatList = useMemo(
    () => Array.from(cacheRef.current.chats.values()).toSorted(
      (a, b) => b.lastActive.getTime() - a.lastActive.getTime(),
    ),
    [chatListVersion],
  );
  // Every request awaiting this user, driving the Agents badge and the per-run marks.
  const { status: pendingStatus, pending: pendingActions } = useActions(overseer);

  // The live line for a chat's row: what its agent is doing right now, read from the same
  // provisional stream the transcript draws from. Undefined until the turn's first event
  // reaches us, so a page loaded mid-turn shows none until the next one.
  const activityLineOf = (chatId: number): string | undefined => {
    const provisional = provisionalRef.current.get(chatId);
    if (!provisional) return undefined;
    if (provisional.compacting) return "Summarizing earlier messages";
    if (provisional.toolCalls.length > 0) {
      // Keep chat-list status generic so free-form executeCode comments stay inside the chat.
      return describeProvisionalBatch(provisional.toolCalls, { includeCodeIntent: false });
    }
    return provisional.reasoning ? "Thinking" : undefined;
  };

  // The list's relative times ("11m", "Yesterday") have to move on in a workspace where nothing
  // else changes, so the list keeps a minute clock while it, or an agent's screen, is showing.
  const listShowing = sidebarMode === true || selectedChatId === null || agentScreen !== null;
  const [listClock, setListClock] = useState(() => new Date());
  useEffect(() => {
    if (!listShowing) return;
    setListClock(new Date());
    const timer = setInterval(() => setListClock(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [listShowing]);

  const {
    visibleChatList,
    chatListNow,
    bucketedVisibleChats,
    agents,
    agentAttention,
    pendingForRun,
  } = useMemo(() => {
    const now = listClock;

    // A request with no chat -- a hook's, or gadget code's outside any chat -- is no run's.
    const byRun = new Map<number, ActionLogEntry[]>();
    for (const record of pendingActions) {
      if (record.chatId === undefined) continue;
      const existing = byRun.get(record.chatId);
      if (existing) existing.push(record);
      else byRun.set(record.chatId, [record]);
    }
    const unreadByRun = new Map<number, number>();
    for (const item of unread?.chats ?? []) {
      if (item.workspaceId === workspaceId && item.unreadMessageCount > 0 && item.notificationsEnabled !== false) {
        unreadByRun.set(item.chatId, item.unreadMessageCount);
      }
    }

    const conversations = ownConversations(chatList);
    const buckets = new Map<ChatTimeBucket, AiChatMetadata[]>();
    for (const chat of conversations) {
      const bucket = getChatTimeBucket(chat.lastActive, now);
      let arr = buckets.get(bucket);
      if (!arr) {
        arr = [];
        buckets.set(bucket, arr);
      }
      arr.push(chat);
    }

    const derived = deriveAgents(chatList, byRun, now, unreadByRun);
    return {
      visibleChatList: conversations,
      chatListNow: now,
      bucketedVisibleChats: CHAT_TIME_BUCKET_ORDER.flatMap((bucket) => {
        const items = buckets.get(bucket);
        if (!items || items.length === 0) return [];
        return [{ bucket, items }];
      }),
      agents: derived,
      agentAttention: agentsNeedingAttention(derived),
      pendingForRun: byRun as ReadonlyMap<number, ActionLogEntry[]>,
    };
  }, [chatList, pendingActions, unread?.chats, workspaceId, listClock]);

  // The agent's own screen and the route's chat compete for the detail pane. The agent wins,
  // because opening it was the user's latest move -- until the route selects a different chat,
  // which is a later move still: a link, a notification, the browser's Back button. Standing the
  // pane down during render rather than from an Effect, as React prescribes for state that has
  // to follow a prop, keeps it from covering the new chat for a frame first.
  const shownScreen = agentScreen?.overChatId === selectedChatId ? agentScreen : null;
  if (shownScreen !== agentScreen) setAgentScreen(null);
  const selectedAgent = shownScreen && agents.find((agent) => agent.key === shownScreen.key);

  // Notify parent when chat list changes. Gated on chatListReady so that we
  // don't report 0 from the empty initial cache before listChats() has completed.
  const onChatCountChangeRef = useRef(onChatCountChange);
  onChatCountChangeRef.current = onChatCountChange;
  const hasChatZero = cacheRef.current.chats.has(0);
  useEffect(() => {
    if (chatListReady) {
      onChatCountChangeRef.current?.(chatList.length, hasChatZero);
    }
  }, [chatList.length, chatListReady, hasChatZero]);

  const onChatListChangeRef = useRef(onChatListChange);
  onChatListChangeRef.current = onChatListChange;
  useEffect(() => {
    if (chatListReady) onChatListChangeRef.current?.(chatList);
  }, [chatList, chatListReady]);

  // Notify parent which workpieces any chat proposes changes to (code written but not merged).
  // Keyed on the set's content, since chat metadata is redelivered wholesale on every lastActive
  // bump.
  const onAnyChatProposedChangesChangeRef = useRef(onAnyChatProposedChangesChange);
  onAnyChatProposedChangesChangeRef.current = onAnyChatProposedChangesChange;
  const anyProposedWorkpieces = [
    ...new Set(chatList.flatMap((meta) => meta.proposedChangeWorkpieces ?? [])),
  ].toSorted((a, b) => a - b);
  const anyProposedWorkpiecesKey = anyProposedWorkpieces.join(",");
  useEffect(() => {
    if (chatListReady) {
      onAnyChatProposedChangesChangeRef.current?.(anyProposedWorkpieces);
    }
    // oxlint-disable-next-line exhaustive-deps -- anyProposedWorkpieces is covered by its key.
  }, [anyProposedWorkpiecesKey, chatListReady]);

  // Keyed on content for the same reason.
  const onChatsWithChangesChangeRef = useRef(onChatsWithChangesChange);
  onChatsWithChangesChangeRef.current = onChatsWithChangesChange;
  const withChanges = chatsWithChanges(chatList);
  const withChangesKey = JSON.stringify(withChanges);
  useEffect(() => {
    if (chatListReady) onChatsWithChangesChangeRef.current?.(withChanges);
    // oxlint-disable-next-line exhaustive-deps -- withChanges is covered by its key.
  }, [withChangesKey, chatListReady]);

  // In sidebar mode, auto-select the most recent chat when none is selected.
  useEffect(() => {
    if (
      sidebarMode &&
      selectedChatId === null &&
      chatListReady &&
      chatList.length > 0
    ) {
      onNavigateToChatRef.current(chatList[0].id, { replace: true });
    }
  }, [sidebarMode, selectedChatId, chatListReady, chatList]);

  // Get messages for selected chat (filter out any undefined slots in sparse array)
  // Memoized to prevent creating new array on every render
  const currentMessages = useMemo(() => {
    if (selectedChatId === null) return [];
    return (cacheRef.current.messages.get(selectedChatId) || []).filter(
      (msg) => msg !== undefined,
    );
  }, [selectedChatId, updateCounter]);
  const currentCompactions = useMemo(() => {
    if (selectedChatId === null) return [];
    return cacheRef.current.compacted.get(selectedChatId) ?? [];
  }, [selectedChatId, updateCounter]);
  const messageStates = useMemo(() => computeMessageStates(currentMessages), [currentMessages]);
  // A pending agent connection request blocks the composer: the user must accept ("Set up") or deny
  // it before continuing the conversation.
  const hasPendingConnectionRequest = useMemo(
    () => currentMessages.some(
      (msg) => msg.type === "connectionRequest" && msg.state === "pending",
    ),
    [currentMessages],
  );
  // Like a connection request, a pending web fetch request holds the agent's turn, oldest first.
  const pendingWebFetchRequestIds = useMemo(
    () => currentMessages.flatMap((msg) =>
      msg.type === "webFetchRequest" && msg.state === "pending" ? [msg.requestId] : []),
    [currentMessages],
  );
  // A pending awaitDecision action also blocks the composer: the agent turn is suspended until the
  // user approves or rejects it, so (like a connection request) further input must wait.
  const hasPendingAwaitedAction = useMemo(
    () => currentMessages.some(
      (msg) => msg.type === "action" &&
        msg.actionLog?.type === "action" &&
        msg.actionLog.state === "pending" &&
        msg.actionLog.description.awaitDecision === true,
    ),
    [currentMessages],
  );
  // While one of these is pending, neither the composer nor a view's Send can add a message.
  const sendBlockedReason = hasPendingConnectionRequest
    ? "Set up or deny the connection request above to continue."
    : hasPendingAwaitedAction
      ? "Approve or reject the pending action above to continue."
      : pendingWebFetchRequestIds.length > 0
        ? "Approve or deny the web fetch request above to continue."
        : undefined;
  // A gadget's stamped format, looked up by the id a finished createGadget call reports, so the
  // transcript can say "Created Doc" with the Doc icon.
  const resolveToolOutput = useCallback(
    (tc: AiToolCall) => resolveToolCallOutput(tc, outputOfWorkpiece),
    [outputOfWorkpiece],
  );

  // Get metadata for selected chat
  const currentChatMetadata =
    selectedChatId !== null ? cacheRef.current.chats.get(selectedChatId) : null;
  const currentProvisionalState =
    selectedChatId !== null
      ? (provisionalRef.current.get(selectedChatId) ?? null)
      : null;

  // The answer streaming in, drawn once it has text or reasoning to show.
  const streamingKey = currentProvisionalState?.answerKey;
  const isAgentActive = !!currentChatMetadata?.activeAgent;
  const streamingAuthor = currentChatMetadata?.activeAgent;
  const streamingText = currentProvisionalState?.text ?? "";
  const streamingEmbeds = currentProvisionalState?.embeds;
  const streamingReasoning = showThinkingTraces ? (currentProvisionalState?.reasoning ?? "") : "";
  const hasProvisionalToolCalls =
    isAgentActive && (currentProvisionalState?.toolCalls.length ?? 0) > 0;
  const currentActivityTitles =
    selectedChatId !== null ? cacheRef.current.activityTitles.get(selectedChatId) : undefined;
  const currentHistoryLoaded =
    selectedChatId !== null && cacheRef.current.loadedHistoryChats.has(selectedChatId);
  const handleActivityTitlesReceived = useCallback(
    (chatId: number, incoming: Record<string, string>) => {
      if (!cacheRef.current.chats.has(chatId) && selectedChatIdRef.current !== chatId) return;
      let titles = cacheRef.current.activityTitles.get(chatId);
      if (!titles) {
        titles = new Map();
        cacheRef.current.activityTitles.set(chatId, titles);
      }
      let changed = false;
      for (const [key, title] of Object.entries(incoming)) {
        if (titles.get(key) !== title) {
          titles.set(key, title);
          changed = true;
        }
      }
      if (changed) forceUpdate();
    },
    [forceUpdate],
  );
  const displayEntries = useMemo(
    () =>
      // Hide agent checkpoints; surface them as turn-level discard actions. User-saved
      // checkpoints get their own compact row so the discard action is attached to the
      // edit that actually created it.
      buildChatDisplayEntries(
          currentMessages, messageStates.changeStatus, currentCompactions, resolveToolOutput, {
            // message() fills this as it adds the message, so currentMessages changes with it.
            keys: selectedChatId !== null ? answerKeysRef.current.get(selectedChatId) : undefined,
            streaming: selectedChatId !== null && streamingKey !== undefined && streamingAuthor &&
                (streamingText.trim() !== "" || streamingReasoning !== "")
              ? {key: streamingKey, chatId: selectedChatId, author: streamingAuthor,
                 text: streamingText, reasoning: streamingReasoning, embeds: streamingEmbeds}
              : undefined,
            isAgentActive,
            hasLiveWorkAfter: hasProvisionalToolCalls,
          }),
    [currentMessages, messageStates, currentCompactions, resolveToolOutput, selectedChatId,
     streamingKey, streamingAuthor, streamingText, streamingReasoning, streamingEmbeds,
     isAgentActive, hasProvisionalToolCalls],
  );
  const latestCommittedSequence = currentMessages.at(-1)?.sequence;
  const trailingLiveWork = isAgentActive ? displayEntries.at(-1) : undefined;
  const activeLiveWorkSpan: ChatActivitySpan | undefined =
    trailingLiveWork?.type === "workRun" && trailingLiveWork.workSummary && trailingLiveWork.workSummary.workCount > 0
      ? { kind: "live", firstSequence: trailingLiveWork.firstSequence, lastSequence: trailingLiveWork.lastWorkSequence }
      : undefined;
  const activeLiveWorkCount =
    trailingLiveWork?.type === "workRun" ? (trailingLiveWork.workSummary?.workCount ?? 0) : 0;
  const { markSpanVisible, liveActivityTitle } = useActivityTitles({
    overseer,
    chatId: selectedChatId,
    isAgentActive,
    hasAuthoritativeMeta: currentChatMetadata !== null && currentChatMetadata !== undefined,
    historyLoaded: currentHistoryLoaded,
    latestCommittedSequence,
    liveWorkSpan: activeLiveWorkSpan,
    liveWorkCount: activeLiveWorkCount,
    titlesForChat: currentActivityTitles,
    onTitlesReceived: handleActivityTitlesReceived,
  });
  const activityTitlePropsFor = (span: ChatActivitySpan, eligible: boolean) => {
    const spanKey = activityTitleKey(span);
    const modelTitle = currentActivityTitles?.get(spanKey);
    return {
      modelTitle,
      seenKey: spanKey,
      onSeen: eligible && !modelTitle ? () => markSpanVisible(span) : undefined,
    };
  };

  const entryTopClasses = useMemo(() => {
    const out: string[] = Array.from({ length: displayEntries.length });
    for (let i = 0; i < displayEntries.length; i++) {
      out[i] = rhythmTopClass(i > 0 ? displayEntries[i - 1] : null, displayEntries[i]);
    }
    return out;
  }, [displayEntries]);

  const queuedSteers = currentChatMetadata?.queuedSteers;

  // A rendered item owns the bookkeeping following it too, so collapsed work/checkpoints
  // cannot leave an uncleareable badge. Compaction/model labels aren't independently read items.
  const timelineStarts = displayEntries.map(entry =>
    entry.type === "workRun" || entry.type === "turnRollup" ? entry.firstSequence : "message" in entry ?
      (entry.type === "message" ? entry.slashCommand?.sequence : undefined) ?? entry.message.sequence : undefined);
  const timelineRanges = timelineReadRanges(timelineStarts, currentMessages);

  // Hide the user name on user message rows when the only human in the chat is the
  // currently-logged-in user (it would just say "you" on every message). If anyone else has ever
  // posted in this chat, or has a steer queued, names stay so it's clear who said what.
  const hideOwnUserName = useMemo(() => {
    if (!currentUser) return false;
    if (queuedSteers?.some((steer) => steer.author.id !== currentUser.id)) return false;
    let sawSelf = !!queuedSteers?.length;
    for (const msg of currentMessages) {
      if (msg.type !== "message" || msg.author.type !== "user") continue;
      if (msg.author.id !== currentUser.id) return false;
      sawSelf = true;
    }
    return sawSelf;
  }, [currentMessages, currentUser, queuedSteers]);

  const lastMessageSequence = currentMessages[currentMessages.length - 1]?.sequence;

  // Auto-open the out-of-credits modal once when the latest message is a usage-limit error.
  const lastMessage = currentMessages[currentMessages.length - 1];
  useEffect(() => {
    if (
      lastMessage &&
      lastMessage.type === "error" &&
      lastMessage.code === "usage_limit" &&
      usageModalShownForRef.current !== lastMessage.sequence
    ) {
      usageModalShownForRef.current = lastMessage.sequence;
      setUsageModalOpen(true);
    }
  }, [lastMessage]);

  const onSelectedChatProposedChangesChangeRef = useRef(onSelectedChatProposedChangesChange);
  onSelectedChatProposedChangesChangeRef.current = onSelectedChatProposedChangesChange;
  // Keyed on the list's *content*: metadata is redelivered wholesale on every lastActive bump,
  // and pushing a fresh (but equal) array into the parent's state each time would re-render it
  // for nothing.
  const codeChatMetadata =
    codeChatId !== null ? cacheRef.current.chats.get(codeChatId) : null;
  const returnChat =
    returnChatId != null ? cacheRef.current.chats.get(returnChatId) : undefined;
  const backLabel = returnChat ? `Back to ${returnChat.title}` : "Back to conversations";
  const codeProposedWorkpieces = codeChatMetadata?.branchGadgets;
  const codeProposedWorkpiecesKey = codeProposedWorkpieces?.join(",") ?? "";
  const codeMetadataLoaded = codeChatMetadata !== undefined;
  useEffect(() => {
    if (codeChatId !== null && !codeMetadataLoaded) {
      return;
    }

    onSelectedChatProposedChangesChangeRef.current?.(codeProposedWorkpieces ?? []);
    // oxlint-disable-next-line exhaustive-deps -- codeProposedWorkpieces is covered by its key.
  }, [codeProposedWorkpiecesKey, codeMetadataLoaded, codeChatId]);

  const onSelectedChatForkedChangeRef = useRef(onSelectedChatForkedChange);
  onSelectedChatForkedChangeRef.current = onSelectedChatForkedChange;
  const codeChatForked = !!codeChatMetadata && (codeChatMetadata.mode === "fork" ||
    (codeChatMetadata.pendingActions ?? 0) > 0 || chatHasProposedChanges(codeChatMetadata));
  useEffect(() => {
    onSelectedChatForkedChangeRef.current?.(codeChatForked);
  }, [codeChatForked]);

  const currentRowBuffer =
    selectedChatId !== null ? (chatChangeRowsRef.current.get(selectedChatId) ?? null) : null;
  // Whether the live window holds *human* draft edits -- the rows the draft banner describes.
  // Server-authored rows (agent edits, mainline merges) share the same stream but must not
  // raise the banner: the agent's activity has its own streaming UI. Derived from the rows
  // (rather than tracked) so pruning -- materialization watermarks, generation bumps -- can
  // never leave it stale.
  const currentHasUserDraftRows =
    currentRowBuffer !== null && currentRowBuffer.rows.some(row => row.submission !== undefined);

  const provisionalToolCalls = currentProvisionalState?.toolCalls ?? [];
  const useConstrainedChatWidth = sidebarMode || constrainChatWidth;

  const codeStreamingActiveFile = codeChatId !== null
    ? provisionalRef.current.get(codeChatId)?.activeEditingFile
    : undefined;
  // The code chat's live-row stream in the subscription shape the code view consumes (see
  // ChatLiveChangeRows). Identity is stable per chat -- the subscription itself outlives row
  // arrivals and buffer pruning -- so consumers subscribe once per chat.
  const codeLiveRows = useMemo((): ChatLiveChangeRows | undefined => {
    if (codeChatId === null) return undefined;
    const chatId = codeChatId;
    return {
      chatId,
      subscribe: (listener) => {
        let listeners = chatChangeRowListenersRef.current.get(chatId);
        if (!listeners) {
          listeners = new Set();
          chatChangeRowListenersRef.current.set(chatId, listeners);
        }
        listeners.add(listener);
        // Replay what the buffer retains (rows arriving during the replay are impossible: this
        // is all synchronous). The consumer dedupes, so redundancy is harmless.
        const buffer = chatChangeRowsRef.current.get(chatId);
        if (buffer) for (const row of buffer.rows) listener(row);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) chatChangeRowListenersRef.current.delete(chatId);
        };
      },
    };
  }, [codeChatId]);

  // The code chat's edit-preview stream in subscription shape (see ChatLiveEditPreviews),
  // stable per chat like the row stream above.
  const codeLiveEditPreviews = useMemo((): ChatLiveEditPreviews | undefined => {
    if (codeChatId === null) return undefined;
    const chatId = codeChatId;
    return {
      chatId,
      subscribe: (listener) => {
        let listeners = editPreviewListenersRef.current.get(chatId);
        if (!listeners) {
          listeners = new Set();
          editPreviewListenersRef.current.set(chatId, listeners);
        }
        listeners.add(listener);
        // Replay the streaming preview, if any, so a consumer subscribing mid-stream (a chat
        // switch, an OT client rebuild) still shows the text streamed so far.
        const streaming = editPreviewsRef.current.get(chatId);
        if (streaming !== undefined) {
          listener({
            kind: "start",
            toolCallId: streaming.toolCallId,
            workpieceId: streaming.workpieceId,
            filename: streaming.filename,
            ...(streaming.textToReplace !== undefined
              ? { textToReplace: streaming.textToReplace } : {}),
          });
          if (streaming.text !== "") {
            listener({ kind: "delta", toolCallId: streaming.toolCallId, delta: streaming.text });
          }
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) editPreviewListenersRef.current.delete(chatId);
        };
      },
    };
  }, [codeChatId]);

  const isCompacting = currentProvisionalState?.compacting === true;

  const hasVisibleProvisionalContent =
    !!currentProvisionalState &&
    (currentProvisionalState.text !== "" ||
      currentProvisionalState.reasoning !== "" ||
      currentProvisionalState.compacting ||
      provisionalToolCalls.length > 0);

  const activeAgent = currentChatMetadata?.activeAgent;
  // Names the chat's own model in the composer even when the picker no longer offers it.
  const chatAgent = activeAgent ?? inferChatAgentFromMessages(currentMessages);

  const isCodeChatActive = codeChatId === null
    ? chatList.some(chat => !!chat.activeAgent) : !!codeChatMetadata?.activeAgent;
  const onAgentActiveChangeRef = useRef(onAgentActiveChange);
  onAgentActiveChangeRef.current = onAgentActiveChange;
  const previousAgentStateRef = useRef<{chatId: number | null; active: boolean} | null>(null);
  useEffect(() => {
    const previous = previousAgentStateRef.current;
    if (!previous || codeChatId !== previous.chatId || isCodeChatActive !== previous.active) {
      onAgentActiveChangeRef.current?.(codeChatId, isCodeChatActive);
    }
    previousAgentStateRef.current = {chatId: codeChatId, active: isCodeChatActive};
  }, [isCodeChatActive, codeChatId]);

  // Loads the page before the oldest message on screen. Held in a ref because the scroll handler is
  // built once, while the loader closes over state that changes each render.
  const loadEarlierRef = useRef<() => void>(() => {});

  // Height of the message area just before an earlier page is prepended. Restoring against it keeps
  // the user on what they were reading instead of jumping them backwards.
  const prependAnchorRef = useRef<number | undefined>(undefined);

  // Track whether user is scrolled to the bottom of the messages area.
  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    // Allow a small tolerance for fractional scroll positions and layout rounding.
    isScrolledToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
    // Approaching the top pulls in the previous page, so a compacted thread reads as one continuous
    // scroll rather than making the user ask for their own history.
    if (el.scrollTop <= EARLIER_PAGE_PREFETCH_PX) loadEarlierRef.current();
  }, []);

  const handleUnreadNavigation = useCallback((pending: boolean) => {
    const el = messagesContainerRef.current;
    isScrolledToBottomRef.current = !pending && !!el &&
      el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
  }, []);

  useLayoutEffect(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    if (prependAnchorRef.current !== undefined) {
      el.scrollTop += el.scrollHeight - prependAnchorRef.current;
      prependAnchorRef.current = undefined;
    } else if (el.scrollHeight <= el.clientHeight) {
      // A short page leaves nothing to scroll, so no scroll event would ever ask for the rest.
      loadEarlierRef.current();
    }
  });

  // Auto-scroll to bottom when messages change, but only if already at bottom
  useLayoutEffect(() => {
    if (isScrolledToBottomRef.current) {
      scrollMessagesToBottom();
    }
  }, [
    currentMessages,
    hasVisibleProvisionalContent,
    isAgentActive,
    queuedSteers?.length,
    scrollMessagesToBottom,
  ]);

  // Always scroll to bottom and close transient chat UI when switching chats.
  useLayoutEffect(() => {
    isScrolledToBottomRef.current = true;
    scrollMessagesToBottom();
  }, [selectedChatId, scrollMessagesToBottom]);
  useEffect(() => {
    setDiscardChangesTarget(null);
    setStaleAcceptChatId(null);
    setUnresolvedConflicts(null);
  }, [selectedChatId]);

  // Initialize title input when selecting a chat
  useEffect(() => {
    if (currentChatMetadata) {
      setTitleInput(currentChatMetadata.title);
    }
  }, [currentChatMetadata?.title]);

  // Update selected model when switching chats
  useEffect(() => {
    if (selectedChatId === null) {
      setSelectedModel(getStoredSelectedModel(userId, availableModels));
    } else {
      // An existing thread takes its active agent's model, else the one that last spoke.
      setSelectedModel(
        fallbackToStoredModelSelection(userId, chatAgent?.id ?? null, availableModels));
    }
  }, [selectedChatId, availableModels, chatAgent?.id, userId]);

  // Keep the ref in sync with selectedChatId state
  useEffect(() => {
    selectedChatIdRef.current = selectedChatId;
  }, [selectedChatId]);

  // Notify parent when the code chat's code-branch snapshot changes (see ChatCodeChanges):
  // its ChatCodeBase plus the current epoch's recorded changes, derived together so the code
  // view never pairs one's stale value with the other's fresh one. Recomputes when the code chat's
  // changes version moves (i.e. a "changes" or "revert" message arrives in it, or a page of its
  // history loads) or when the codeBase's *content* changes -- metadata is redelivered on every
  // chat activity (title, lastActive, ...), so it is deduped by signature. "merge" messages bump
  // neither directly: the epoch reset they perform arrives through the metadata's codeBase
  // (advanced epoch, cleared pins, bumped generation), redelivered with the merge.
  const codeBaseSignature = codeChatMetadata
    ? JSON.stringify(codeChatMetadata.codeBase ?? null) : undefined;
  const codeChangesVersion =
    codeChatId !== null ? (changesVersionsRef.current.get(codeChatId) ?? 0) : 0;
  const readFileBlob = useCallback((oid: string) => overseer.readBlob(oid), [overseer]);
  useEffect(() => {
    if (codeChatId === null || codeBaseSignature === undefined ||
        !cacheRef.current.messages.has(codeChatId) ||
        staleBoundaryChatsRef.current.has(codeChatId)) {
      // No chat selected, its metadata or history hasn't loaded yet, or a revert left its oldest
      // boundary stale -- the code view can't build the chat's doc until all are current.
      onChatChangesChange?.(undefined);
      return;
    }

    // Read messages and metadata directly from the cache (always current) rather than using the
    // memoized currentMessages, so we don't need them as dependencies.
    const messages = (cacheRef.current.messages.get(codeChatId) || []).filter(
      (msg) => msg !== undefined,
    );
    const codeBase = cacheRef.current.chats.get(codeChatId)?.codeBase;
    const { epochChange, rowsThrough } = computeChatEpochChanges(
      messages,
      cacheRef.current.compacted.get(codeChatId)?.[0],
      codeBase,
    );

    onChatChangesChange?.({ chatId: codeChatId, codeBase, epochChange, rowsThrough });
  }, [
    codeChangesVersion,
    codeChatId,
    codeBaseSignature,
    onChatChangesChange,
  ]);

  useEffect(() => {
    onLiveRowsChange?.(codeLiveRows);
  }, [codeLiveRows, onLiveRowsChange]);

  useEffect(() => {
    onLiveEditPreviewsChange?.(codeLiveEditPreviews);
  }, [codeLiveEditPreviews, onLiveEditPreviewsChange]);

  const onStreamingActiveFileChangeRef = useRef(onStreamingActiveFileChange);
  onStreamingActiveFileChangeRef.current = onStreamingActiveFileChange;
  useEffect(() => {
    if (codeChatId !== null) {
      onStreamingActiveFileChangeRef.current?.(codeChatId, codeStreamingActiveFile);
    }
  }, [codeStreamingActiveFile, codeChatId]);

  // Deliver one edit-preview event to a chat's subscribers. Touches only refs, so the
  // first-render closures the subscriber instance captures stay correct.
  const emitEditPreviewEvent = (chatId: number, event: EditPreviewEvent) => {
    editPreviewListenersRef.current.get(chatId)?.forEach((listener) => listener(event));
  };
  // The turn-boundary mop-up: drop all of a chat's preview state (see EditPreviewEvent's
  // `reset`). Emitted even when no preview is *streaming* -- finished previews awaiting their
  // rows live in the consumer, which this tells to let go of them.
  const resetEditPreviews = (chatId: number) => {
    editPreviewsRef.current.delete(chatId);
    emitEditPreviewEvent(chatId, { kind: "reset" });
  };

  // Proper class implementation of AiChatSubscriber
  // This is necessary so the server receives a single stub for the object,
  // not separate stubs for each method
  class ChatSubscriberImpl extends RpcTarget implements AiChatSubscriber {
    streamGeneration(generation: number) {
      if (
        lastStreamGenerationRef.current !== undefined &&
        lastStreamGenerationRef.current !== generation
      ) {
        // The DO fully restarted since our last subscription; any in-flight provisional streams
        // were lost and will be re-streamed from scratch. Discard stale provisional state so the
        // re-streamed content isn't appended to it. Clearing all chats is safe: provisional state
        // is purely ephemeral display state, and idle chats already have none.
        provisionalRef.current.clear();
        // Reset every subscribed chat's previews, not just those with a streaming entry:
        // consumers also hold finished previews awaiting rows that were lost with the DO.
        for (const chatId of editPreviewListenersRef.current.keys()) resetEditPreviews(chatId);
        forceUpdate();
      }
      lastStreamGenerationRef.current = generation;
    }

    metadata(chat: AiChatMetadata) {
      // When the agent stops running (activeAgent becomes unset), do a final full clear of this
      // chat's provisional streaming state. This generally shouldn't be necessary because chat
      // stream state is cleared when the final message arrives and code stream state is cleared
      // when the finalized changes arrive, but doing this final clear will "mop up" if there
      // were any inconsistencies in the streaming.
      const prevChat = cacheRef.current.chats.get(chat.id);
      if (prevChat?.activeAgent && !chat.activeAgent) {
        provisionalRef.current.delete(chat.id);
        resetEditPreviews(chat.id);
      }

      // A compaction that lands while the chat is open publishes a boundary the client only gets
      // with a page, so refetch instead of waiting for a reload. Asking whether that boundary is
      // already loaded makes this idempotent: paging back adds boundaries rather than replacing
      // them, so an extra fetch can neither miss a compaction nor undo an expansion.
      if (cacheRef.current.messages.has(chat.id) && chat.compactedTo !== undefined &&
          !cacheRef.current.compacted.get(chat.id)?.some(({to}) => to === chat.compactedTo)) {
        void refreshBoundaryRef.current(chat.id);
      }

      // A generation bump obsoletes buffered rows: a *destructive* bump (revert / draft
      // discard -- no `prior`) erased every row, so drop them all; a content-preserving bump
      // (a merge's epoch reset) retires the closed generation's rows but the code view may
      // still be draining its tail, so keep exactly the prior generation and the new one.
      // (The buffers are advisory replay caches -- the OT client dedupes and prunes on its own
      // stream position -- so pruning here is memory hygiene, not correctness.)
      const codeBase = chat.codeBase;
      if (prevChat !== undefined && codeBase !== undefined &&
          (prevChat.codeBase?.generation ?? 0) !== codeBase.generation) {
        const keepFrom = codeBase.prior?.generation ?? codeBase.generation;
        if (pruneChatChangeRows(chatChangeRowsRef.current, chat.id,
                                row => row.generation >= keepFrom)) {
          setLiveRowsVersion((prev) => prev + 1);
        }
      }

      cacheRef.current.chats.set(chat.id, chat);
      bumpChatListVersion();
      forceUpdate();
    }

    deleted(chatId: number) {
      // Remove from cache
      cacheRef.current.chats.delete(chatId);
      cacheRef.current.messages.delete(chatId);
      cacheRef.current.compacted.delete(chatId);
      cacheRef.current.activityTitles.delete(chatId);
      cacheRef.current.loadedHistoryChats.delete(chatId);
      removeChatFromActionMessageIndex(chatId);
      provisionalRef.current.delete(chatId);
      answerKeysRef.current.delete(chatId);
      editPreviewsRef.current.delete(chatId);
      chatChangeRowsRef.current.delete(chatId);
      bumpChatListVersion();

      // If currently viewing this chat, go back to list
      // Use replace to prevent browser-back returning to the deleted chat
      if (selectedChatIdRef.current === chatId) {
        onNavigateToChatRef.current(null, { replace: true });
      }

      forceUpdate();
    }

    changeApplied(
      chatId: number,
      generation: number,
      revision: number,
      author: AiChatAuthorInfo,
      change: CodeChange,
      submission?: { clientId: string; seq: number },
    ) {
      let buffer = chatChangeRowsRef.current.get(chatId);
      if (!buffer) {
        buffer = { rows: [], seen: new Set(), lastUserEditAt: null };
        chatChangeRowsRef.current.set(chatId, buffer);
      }
      // Dedupe: subscribe-replay redelivers every retained row (see Overseer.subscribeToChat).
      const key = `${generation}:${revision}`;
      if (buffer.seen.has(key)) return;
      buffer.seen.add(key);
      const row: ChatChangeRow = {
        generation, revision, author, change,
        ...(submission !== undefined ? { submission } : {}),
      };
      buffer.rows.push(row);
      if (submission !== undefined) {
        // Only human submissions drive the draft banner (see ChatChangeRowBuffer).
        buffer.lastUserEditAt = new Date();
      }
      // Deliver to subscribers synchronously: the message that materializes this row may prune
      // it from the buffer before any effect runs (see ChatLiveChangeRows).
      chatChangeRowListenersRef.current.get(chatId)?.forEach((listener) => listener(row));
      setLiveRowsVersion((prev) => prev + 1);
      scheduleUpdate();
    }

    message(msg: AiChatMessage) {
      // Use sequence number as index to make this idempotent
      // This handles both duplicate subscriptions (React strict mode) and race conditions

      // Get or initialize messages array for this chat
      let messages = cacheRef.current.messages.get(msg.chatId);
      if (!messages) {
        messages = [];
        cacheRef.current.messages.set(msg.chatId, messages);
      }

      // Set message at sequence index (idempotent)
      messages[msg.sequence] = msg;
      indexActionMessage(msg);

      // Update last message timestamp
      if (
        !cacheRef.current.lastMessageTimestamp ||
        msg.timestamp > cacheRef.current.lastMessageTimestamp
      ) {
        cacheRef.current.lastMessageTimestamp = msg.timestamp;
      }

      // Only trigger proposed-changes recomputation for message types that affect the code.
      // "merge" is excluded: the epoch reset it performs reaches the doc through the metadata's
      // codeBase.epoch (redelivered with the merge), which the chat-doc effect above depends on
      // -- recomputing here as well would race the metadata and transiently pair the old epoch's
      // updates with the new epoch's (empty) pin set.
      if (msg.type === "changes" || msg.type === "revert") {
        bumpChangesVersion(msg.chatId);
      }

      // A revert reaching past the oldest loaded boundary changed it on the server; see
      // staleBoundaryChatsRef.
      if (msg.type === "revert") {
        let oldest = cacheRef.current.compacted.get(msg.chatId)?.[0];
        if (oldest !== undefined && msg.revertFrom < oldest.to) {
          staleBoundaryChatsRef.current.add(msg.chatId);
          void refreshStaleBoundary(msg.chatId);
        }
      }

      // A "changes" message's watermark absorbs the rows it materialized; drop our copies (see
      // AiChatMessageBody.watermark). Rows of other generations are untouched -- revisions
      // restart per generation, so an unqualified prune could clear the wrong stream's rows.
      if (msg.type === "changes" && msg.watermark !== undefined) {
        const { changesGeneration, throughRevision } = msg.watermark;
        if (pruneChatChangeRows(chatChangeRowsRef.current, msg.chatId,
                                row => row.generation !== changesGeneration ||
                                       row.revision > throughRevision)) {
          setLiveRowsVersion((prev) => prev + 1);
        }
      }

      // The turn-flush "changes" message covers every row a successful edit appended, and an
      // error message ends the step -- either way this step's previews are over (ordinarily
      // each previewed edit's own row already resolved it; see WorkpieceCodeInterface).
      if (msg.type === "changes" || msg.type === "error") {
        resetEditPreviews(msg.chatId);
      }

      const provisional = provisionalRef.current.get(msg.chatId);
      if (provisional) {
        if (msg.type === "message") {
          // The stored row keeps the streaming row's key, and so its views, only when this client
          // saw the whole text: one that joined mid-answer, or lost deltas while it reconnected,
          // would keep views at the wrong blocks.
          if (provisional.answerKey !== undefined && msg.author.type === "agent" &&
              msg.message === provisional.text) {
            let keys = answerKeysRef.current.get(msg.chatId);
            if (!keys) answerKeysRef.current.set(msg.chatId, keys = new Map());
            keys.set(msg.sequence, provisional.answerKey);
          }
          clearProvisionalTextState(provisional);
        } else if (msg.type === "changes") {
          clearProvisionalCodeState(provisional);
        } else if (msg.type === "error") {
          clearProvisionalTextState(provisional);
          clearProvisionalCodeState(provisional);
        }

        if (isProvisionalChatStateEmpty(provisional)) {
          provisionalRef.current.delete(msg.chatId);
        }
      }

      forceUpdate();
    }

    stream(chatId: number, event: AiChatStreamEvent) {
      let provisional = provisionalRef.current.get(chatId);

      if (!provisional) {
        provisional = createProvisionalChatState();
        provisionalRef.current.set(chatId, provisional);
      }

      switch (event.type) {
        case "streamReset":
          // A failed model request is being retried: drop everything it streamed, as an error
          // message would, so the retry's output doesn't append to the failed attempt's.
          clearProvisionalTextState(provisional);
          clearProvisionalCodeState(provisional);
          resetEditPreviews(chatId);
          break;
        case "compacting":
          provisional.compacting = true;
          break;
        case "compacted":
          provisional.compacting = false;
          if (event.nothingToCompact) {
            toastsRef.current.add({
              title: "Nothing to compact — there are no earlier messages to summarize.",
            });
          }
          break;
        case "textDelta":
          provisional.text += event.delta;
          if (event.embeds) provisional.embeds = {...provisional.embeds, ...event.embeds};
          break;
        case "reasoningDelta":
          provisional.reasoning += event.delta;
          break;
        case "toolCallStarted": {
          getOrCreateProvisionalToolCall(
            provisional,
            event.toolCallId,
            event.toolName,
          );
          break;
        }
        case "toolCodeDelta": {
          const toolCall = getOrCreateProvisionalToolCall(
            provisional,
            event.toolCallId,
            null,
          );
          toolCall.code += event.delta;
          break;
        }
        case "toolOutputDelta": {
          const toolCall = getOrCreateProvisionalToolCall(
            provisional,
            event.toolCallId,
            null,
          );
          toolCall.output += event.delta;
          break;
        }
        case "toolCallFinished": {
          const toolCall = getOrCreateProvisionalToolCall(
            provisional,
            event.toolCallId,
            null,
          );
          toolCall.finished = true;
          break;
        }
        case "setActiveFile":
          provisional.activeEditingFile = event.file ?? null;
          // Also tell the editor straight away. The effect above only runs on re-render, which is
          // too late for the tab to follow the very first file of a turn.
          if (chatId === codeChatIdRef.current) {
            onStreamingActiveFileChangeRef.current?.(chatId, event.file ?? null);
          }
          break;
        case "toolCallOutputFormat": {
          const toolCall = getOrCreateProvisionalToolCall(
            provisional,
            event.toolCallId,
            null,
          );
          toolCall.outputFormat = event.output;
          break;
        }
        case "toolCallTarget": {
          // Surfaces the file name during streaming for writes and edits so the frontend can update.
          const toolCall = getOrCreateProvisionalToolCall(
            provisional,
            event.toolCallId,
            null,
          );
          toolCall.target = event.file.filename;
          break;
        }
        case "editPreviewStart":
          editPreviewsRef.current.set(chatId, {
            toolCallId: event.toolCallId,
            workpieceId: event.file.workpieceId,
            filename: event.file.filename,
            ...(event.textToReplace !== undefined
              ? { textToReplace: event.textToReplace } : {}),
            text: "",
          });
          emitEditPreviewEvent(chatId, {
            kind: "start",
            toolCallId: event.toolCallId,
            workpieceId: event.file.workpieceId,
            filename: event.file.filename,
            ...(event.textToReplace !== undefined
              ? { textToReplace: event.textToReplace } : {}),
          });
          break;
        case "editPreviewDelta": {
          const preview = editPreviewsRef.current.get(chatId);
          if (preview !== undefined && preview.toolCallId === event.toolCallId) {
            preview.text += event.delta;
          }
          emitEditPreviewEvent(chatId,
            { kind: "delta", toolCallId: event.toolCallId, delta: event.delta });
          break;
        }
        case "editPreviewClear": {
          const preview = editPreviewsRef.current.get(chatId);
          if (preview !== undefined && preview.toolCallId === event.toolCallId) {
            editPreviewsRef.current.delete(chatId);
          }
          // Forwarded regardless of which call it names: a failed call's clear arrives at
          // execution time, when a later call's preview may already be the streaming one, and
          // the consumer still holds the named call's finished preview.
          emitEditPreviewEvent(chatId, { kind: "clear", toolCallId: event.toolCallId });
          break;
        }
      }

      if (provisional.answerKey === undefined && (provisional.text || provisional.reasoning)) {
        provisional.answerKey = `answer-${chatId}-${nextAnswerKeyRef.current++}`;
      }

      if (isProvisionalChatStateEmpty(provisional)) {
        provisionalRef.current.delete(chatId);
      }

      scheduleUpdate();
    }
  }

  // Keep stable subscriber instance across re-renders
  const subscriberRef = useRef(new ChatSubscriberImpl());

  // Subscribe to chat updates
  useEffect(() => {
    let isMounted = true;

    const subscribe = async () => {
      try {
        // Subscribe using startAfter if we have a last message timestamp
        const startAfter = cacheRef.current.lastMessageTimestamp || undefined;

        // Don't await - subscribeToChat returns a promise that doesn't resolve until disconnect
        // Store the promise itself as the subscription
        // Pass the subscriber instance (which is now a proper class instance)
        const subscription = overseer.subscribeToChat(
          subscriberRef.current,
          startAfter,
        );

        subscriptionRef.current = subscription;

        if (isMounted) {
          setIsSubscribed(true);
          for (const chatId of staleBoundaryChatsRef.current) void refreshStaleBoundary(chatId);

          // After subscribing, load the list of chats and models
          // This is safe because subscription will catch any new activity
          const [chats, models, syncedUserId] = await Promise.all([
            overseer.listChats(),
            overseer.listModels(),
            syncSelectedModel(authenticatedApiRef.current),
          ]);

          chats.forEach((chat) => {
            cacheRef.current.chats.set(chat.id, chat);
          });
          bumpChatListVersion();
          setChatListReady(true);

          // The effect that follows the selected chat picks the model from these.
          cacheModels(syncedUserId, models);
          setAvailableModels(models);
          setModelsLoading(false);

          forceUpdate();
        }
      } catch (err) {
        if (isMounted) setModelsLoading(false);
        if (!logRpcFailure("Failed to subscribe to chats:", err)) {
          reportIssue('chat.subscription-load', err)
          toasts.add({ title: "Unable to load conversations", variant: "error" });
        }
      }
    };

    subscribe();

    // Set up reconnection handling
    overseer.onRpcBroken?.((error) => {
      console.warn("RPC connection broken:", error);
      setIsSubscribed(false);
      // Cache persists, component will get new overseer prop and resubscribe
    });

    return () => {
      isMounted = false;
      if (subscriptionRef.current) {
        subscriptionRef.current[Symbol.dispose]();
      }
      // Note: subscriberRef.current stays alive for potential resubscription
    };
  }, [overseer]);

  // Patch cached chat messages on action upserts.
  useActionEntries(overseer, (record) => {
    if (applyActionLogUpdateToCachedMessages(record)) scheduleUpdate();
  });
  // On a resumed reconnect the subscription replays the gap, so the entries above cover cached
  // cards. Otherwise (cold open, or the prior session never settled) re-fetch cached action
  // cards whose log can still change: blank or pending cards (a resolution may have landed
  // while we were away), and bindHook cards, which stay mutable after resolution (`enabled`
  // toggles). Runs after useActionEntries, whose effect creates the store and its resumed flag.
  useEffect(() => {
    if (actionLogResumed(overseer)) return;
    let cancelled = false;
    const targets = [...cacheRef.current.actionMessages.values()].flatMap((locations) => {
      const location = locations.values().next().value;
      const msg = location && getCachedActionMessage(location)?.msg;
      return msg && (!msg.actionLog || msg.actionLog.state === "pending" ||
          msg.actionLog.type === "bindHook") ? [location] : [];
    });

    const refresh = async (location: { chatId: number; sequence: number }) => {
      try {
        const fetched = await overseer.getChatMessage(location.chatId, location.sequence);
        if (cancelled || fetched?.type !== "action" || !fetched.actionLog) return;
        // Resolution is monotonic: never regress a card another channel already resolved.
        const current = getCachedActionMessage(location)?.msg;
        if (fetched.actionLog.state === "pending" &&
            current?.actionLog && current.actionLog.state !== "pending") return;
        if (applyActionLogUpdateToCachedMessages(fetched.actionLog)) scheduleUpdate();
      } catch (err) {
        console.error("Failed to refresh action card:", err);
      }
    };

    // A few at a time: a large cache refreshing all at once would flood the workspace DO.
    let next = 0;
    for (let i = Math.min(4, targets.length); i > 0; i--) {
      void (async () => {
        while (next < targets.length) {
          if (cancelled) return;
          await refresh(targets[next++]);
        }
      })();
    }
    return () => { cancelled = true; };
  }, [overseer]);

  // Reset per-chat UI state when selectedChatId changes
  useEffect(() => {
    setExpandedToolCalls(new Set());
    setExpandedActions(new Set());
    setExpandedErrors(new Set());
    setIsLoadingEarlier(false);
    setIsEditingTitle(false);
    setSidebarActiveTab("chat");
  }, [selectedChatId]);


  // Caches a chat's freshly loaded tail page.
  const applyLoadedHistory = (chatId: number, page: AiChatHistoryPage) => {
    cacheHistoryPage(chatId, page);

    // Update last message timestamp if needed
    if (page.messages.length > 0) {
      const lastMsg = page.messages[page.messages.length - 1];
      if (
        !cacheRef.current.lastMessageTimestamp ||
        lastMsg.timestamp > cacheRef.current.lastMessageTimestamp
      ) {
        cacheRef.current.lastMessageTimestamp = lastMsg.timestamp;
      }
    }

    // History may contain change-affecting messages that the subscriber
    // didn't deliver (they predated the subscription). Bump the version so
    // the proposed-changes effect re-evaluates with the loaded messages.
    bumpChangesVersion(chatId);
    forceUpdate();
  };

  // Load chat history when selectedChatId changes to a non-null value
  useEffect(() => {
    if (selectedChatId === null) return;

    // Fetch the checkpoint history page if we don't have messages yet OR if messages were only
    // populated by live subscription events (so persisted activityTitles & history readiness load).
    const hasMessages = cacheRef.current.messages.has(selectedChatId);
    if (!hasMessages || !cacheRef.current.loadedHistoryChats.has(selectedChatId)) {
      let cancelled = false;
      if (!hasMessages) setIsLoading(true);
      (async () => {
        try {
          const page = await overseer.getChatHistory(selectedChatId);
          if (cancelled) return;
          applyLoadedHistory(selectedChatId, page);
        } catch (err) {
          console.error("Failed to load chat history:", err);
          // If loading fails (e.g., invalid chat ID) and we have no live messages, return to list.
          if (!cancelled && !hasMessages) {
            onNavigateToChatRef.current(null, { replace: true });
          }
        } finally {
          if (!cancelled && !hasMessages) {
            setIsLoading(false);
          }
        }
      })();

      return () => {
        cancelled = true;
      };
    }
    // LSP reports an error here, but tsc does not.
    // The LSP error is due to bugs that need to be fixed in Cap'n Web.
  }, [selectedChatId, overseer]);

  // The code chat's history too, when another chat is shown over it: the code view's snapshot
  // is built from it, and after a reload nothing else would load it.
  useEffect(() => {
    if (codeChatId === null || codeChatId === selectedChatId ||
        cacheRef.current.messages.has(codeChatId)) return;
    const chatId = codeChatId;
    let cancelled = false;
    overseer.getChatHistory(chatId).then(
      (page) => { if (!cancelled) applyLoadedHistory(chatId, page); },
      (err) => {
        if (!cancelled && !logRpcFailure("Failed to load the code chat's history:", err)) {
          reportIssue("chat.code-chat-history", err);
        }
      },
    );
    return () => { cancelled = true; };
  }, [codeChatId, selectedChatId, overseer]);

  // While the chat is shown, the workspace keeps the model provider's cache of it warm. Disposing
  // the call's promise disposes the lease it resolves to, even if it hasn't resolved yet.
  useEffect(() => {
    if (selectedChatId === null) return;
    const lease = overseer.viewChat(selectedChatId);
    return () => lease[Symbol.dispose]();
  }, [overseer, selectedChatId]);

  // Sequence of the oldest message loaded, or undefined once the thread's start is loaded. Paging
  // asks for what precedes it, so the control disappears exactly when there is nothing earlier.
  const oldestLoadedSequence = currentMessages[0]?.sequence;
  const hasEarlierMessages = oldestLoadedSequence !== undefined && oldestLoadedSequence > 0;

  // Load the page before the oldest message on screen. Those messages are all older than anything
  // the subscription delivers, so lastMessageTimestamp is left alone.
  const handleShowEarlierMessages = async () => {
    if (selectedChatId === null || !hasEarlierMessages || isLoadingEarlier) return;

    setIsLoadingEarlier(true);
    try {
      const page = await overseer.getChatHistory(selectedChatId, oldestLoadedSequence);
      prependAnchorRef.current = messagesContainerRef.current?.scrollHeight;
      cacheHistoryPage(selectedChatId, page);

      // The page's own change-affecting messages now stand in for the boundary's merged update.
      bumpChangesVersion(selectedChatId);
      forceUpdate();
    } catch (err) {
      console.error("Failed to load earlier messages:", err);
      toasts.add({ title: "Failed to load earlier messages", variant: "error" });
    } finally {
      setIsLoadingEarlier(false);
    }
  };

  loadEarlierRef.current = () => { void handleShowEarlierMessages(); };

  // The open chat's mode is the chat's, changed as soon as the chooser changes, even mid-turn
  // (see Overseer.setChatMode()). The choice shows until the call settles, by which time the
  // chat's metadata carries it; a refusal puts back what the chat says.
  const [chatModeChange, setChatModeChange] = useState<{ chatId: number; mode: ChatMode } | null>(null);
  const openChatMode: ChatMode =
    (chatModeChange !== null && chatModeChange.chatId === selectedChatId ? chatModeChange.mode : undefined) ??
    // Until the chat's metadata arrives, nothing is shown as accepting itself.
    currentChatMetadata?.mode ?? "review";
  const handleChatModeChange = async (mode: ChatMode) => {
    if (selectedChatId === null) return;
    const change = { chatId: selectedChatId, mode };
    setChatModeChange(change);
    try {
      await overseer.setChatMode(change.chatId, mode);
    } catch (err) {
      console.error("Failed to change the chat's mode:", err);
      toasts.add({
        title: "Failed to change the mode",
        description: rpcFailureDescription(err),
        variant: "error",
      });
    } finally {
      setChatModeChange((current) => current === change ? null : current);
    }
  };

  // A new chat starts in the mode the user last started one in. Restricted-data mode does not
  // permit Auto, so a remembered Auto starts it in Review, and stays remembered for other
  // workspaces: only a mode the user chose here is remembered when the chat starts.
  const [newChatModeChoice, setNewChatModeChoice] = useState<ChatMode | null>(null);
  const startMode = newChatMode(userId, restricted === true, newChatModeChoice);
  const rememberNewChatMode = () => {
    if (newChatModeChoice === startMode) storeChatMode(userId, startMode);
  };

  // Handle sending a message (always called from ChatComposer with explicit messageText)
  const handleSend = async (
    messageText?: string | SlashCommandRequest,
    modelId?: string | null,
    options?: ChatMessageOptions,
  ) => {
    const message = typeof messageText === "string" ? messageText.trim() : messageText ?? "";
    if (!message && !options?.attachments?.length) return;

    // Use provided modelId or fall back to selectedModel
    const model = modelId !== undefined ? modelId : selectedModel;

    try {
      if (selectedChatId === null) {
        // Create a new chat (with optional capsules).
        const newChatId = await overseer.newChat(message, model, startMode, options);
        rememberNewChatMode();
        onNavigateToChatRef.current(newChatId);
      } else {
        // Send message to existing chat.
        await overseer.sendChatMessage(selectedChatId, message, model, options);
      }
    } catch (err) {
      if (!logRpcFailure("Failed to send message:", err, { reportSite: "chat.send" })) {
        toasts.add({
          title: "Failed to send message",
          description: rpcFailureDescription(err),
          variant: "error",
        });
      }
      throw err;
    }
  };

  // Handle creating a new chat from the sidebar (always creates, never sends to existing)
  const handleNewChatSend = async (
    messageText?: string | SlashCommandRequest,
    modelId?: string | null,
    options?: ChatMessageOptions,
  ) => {
    const message = typeof messageText === "string" ? messageText.trim() : messageText ?? "";
    if (!message && !options?.attachments?.length) return;
    const model = modelId !== undefined ? modelId : selectedModel;
    try {
      const newChatId = await overseer.newChat(message, model, startMode, options);
      rememberNewChatMode();
      onNavigateToChatRef.current(newChatId);
    } catch (err) {
      if (!logRpcFailure("Failed to create new chat:", err, { reportSite: "chat.new" })) {
        toasts.add({
          title: "Failed to start conversation",
          description: rpcFailureDescription(err),
          variant: "error",
        });
      }
      throw err;
    }
  };

  // Handle model change
  const handleModelChange = (modelId: string | null) => {
    setSelectedModel(modelId);
    persistSelectedModel(authenticatedApi, userId, modelId);
  };

  // Handle stopping the agent
  const handleStop = async () => {
    if (selectedChatId === null) return;

    try {
      await overseer.stopAgent(selectedChatId);
    } catch (err) {
      console.error("Failed to stop agent:", err);
      toasts.add({ title: "Failed to stop agent", variant: "error" });
      throw err;
    }
  };

  // Handle saving chat title
  const handleSaveChatTitle = async () => {
    if (selectedChatId === null || !titleInput.trim()) {
      return;
    }

    try {
      await overseer.setChatTitle(selectedChatId, titleInput.trim());

      // Update the cache with the new title
      const chat = cacheRef.current.chats.get(selectedChatId);
      if (chat) {
        cacheRef.current.chats.set(selectedChatId, {
          ...chat,
          title: titleInput.trim(),
        });
        forceUpdate();
      }

      setIsEditingTitle(false);
      toasts.add({ title: "Chat title updated successfully", variant: "success" });
    } catch (err) {
      console.error("Failed to update chat title:", err);
      toasts.add({ title: "Failed to update chat title", variant: "error" });
    }
  };

  // Handle canceling title edit
  const handleCancelTitleEdit = () => {
    setTitleInput(currentChatMetadata?.title || "");
    setIsEditingTitle(false);
  };

  // Handle deleting a chat. Can be called from the chat header (no args) or the
  // chat list (with explicit chatId/title).
  const handleDeleteChat = (chatId?: number, chatTitle?: string) => {
    const id = chatId ?? selectedChatId;
    const title = chatTitle ?? currentChatMetadata?.title ?? "this chat";
    if (id === null || id === undefined) return;
    setDeleteTarget({ id, title });
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      await overseer.deleteChat(deleteTarget.id);
      toasts.add({ title: "Chat deleted successfully", variant: "success" });
    } catch (err) {
      console.error("Failed to delete chat:", err);
      toasts.add({ title: "Failed to delete chat", variant: "error" });
    }
    setIsDeleting(false);
    setDeleteTarget(null);
  };

  const cancelListRename = () => {
    renamingChatIdRef.current = null;
    setRenamingChatId(null);
  };

  const startListRename = (chatId: number, title: string) => {
    renamingChatIdRef.current = chatId;
    setRenamingInput(title);
    setRenamingChatId(chatId);
  };

  // Handle saving a renamed chat from the list view
  const handleSaveListRename = async (chatId: number) => {
    if (renamingChatIdRef.current !== chatId) return;

    renamingChatIdRef.current = null;
    setRenamingChatId(null);

    const trimmed = renamingInput.trim();
    const existing = cacheRef.current.chats.get(chatId);
    // Cancel on empty or no-op so commit-on-blur doesn't fire pointless RPCs.
    if (!trimmed || trimmed === existing?.title) return;

    try {
      await overseer.setChatTitle(chatId, trimmed);
      if (existing) {
        cacheRef.current.chats.set(chatId, {
          ...existing,
          title: trimmed,
        });
        bumpChatListVersion();
        forceUpdate();
      }
      toasts.add({ title: "Chat title updated successfully", variant: "success" });
    } catch (err) {
      console.error("Failed to update chat title:", err);
      toasts.add({ title: "Failed to update chat title", variant: "error" });
    }
  };

  // Handle accepting the chat's proposed changes. A merge always takes everything the chat
  // proposes -- live drafts are swept in and there is no partial accept (see
  // Overseer.mergeChanges()). Accepting is only ever a fast-forward; a "stale" outcome (mainline
  // advanced past the chat's pins) is expected control flow that opens the update-from-mainline
  // dialog rather than an error.
  //
  // The accept applies the chat's requests too, first. A request that fails to apply stops it
  // with nothing merged, and the tray shows which one and what is waiting on it. A resource the
  // chat created is accepted unsaved, and its card in the transcript then offers saving it.
  //
  // `through` bounds the accept by what the tray showed when the user clicked, so that a request
  // arriving meanwhile, which they never saw, waits for the next accept.
  const handleMergeChanges = async (through = acceptThrough(branchRequests)) => {
    if (selectedChatId === null) return;
    try {
      const result = await overseer.mergeChanges(selectedChatId, { through });
      if (result.outcome === "stale") {
        setStaleAcceptChatId(selectedChatId);
        return;
      }
      if (result.outcome === "failed") {
        toasts.add({
          title: "A request could not be applied",
          description: "The chat's code changes were not accepted.",
          variant: "error",
        });
        return;
      }
      toasts.add({ title: "Changes accepted", variant: "success" });
    } catch (err) {
      console.error("Failed to accept changes:", err);
      toasts.add({
        title: "Failed to accept changes",
        description: rpcFailureDescription(err),
        variant: "error",
      });
    }
  };

  // What "Accept changes" does. The server merges whatever the chat's files hold, so leftover
  // conflict markers are caught here: the files that the chat's merges listed as conflicted are
  // searched for one, and finding any puts the decision to the user. Content that has not
  // loaded cannot be searched, and holds nothing up. A file nobody has edited since its merge
  // is read from the commit the chat is pinned at, which the merge wrote.
  const overseerFileReader: CommitFileReader = {
    listTree: (commitId) => overseer.listTree(commitId),
    readFilesAtCommit: (commitId, paths) => overseer.readFilesAtCommit(commitId, paths),
    listChangedPaths: (fromCommit, toCommit) => overseer.listChangedPaths(fromCommit, toCommit),
    readBlob: (oid) => overseer.readBlob(oid),
  };
  const handleAcceptChanges = async () => {
    // The banner's button is disabled meanwhile; the tray's Retry gets here too.
    if (acceptBlocked !== undefined) {
      toasts.add({ title: acceptBlocked });
      return;
    }
    const chatId = selectedChatId;
    const through = acceptThrough(branchRequests);
    const reader = chatContent?.chatId === chatId ? chatContent : undefined;
    const content = reader?.read();
    if (reader !== undefined && content !== undefined) {
      const conflicted = listConflictedFiles(currentMessages, messageStates.changeStatus);
      // What is searched is the content on screen, and what the server merges is the content
      // it has been sent. While an edit is on its way the two differ, and the edit may be the
      // one that removed the last marker.
      if (conflicted.length > 0 && reader.hasLocalEdits()) {
        toasts.add({
          title: "Your latest edits are still being saved. Try accepting again in a moment.",
        });
        return;
      }
      const pins = currentChatMetadata?.codeBase?.pins ?? [];
      let unresolved: UnresolvedConflict[];
      try {
        unresolved = await findUnresolvedConflicts(
          conflicted, content,
          (gadgetId) => pins.find((pin) => pin.gadgetId === gadgetId)?.baseCommit,
          (commitId, paths) => commitFileStore.readFiles(overseerFileReader, commitId, paths));
      } catch (err) {
        console.error("Failed to check for merge conflicts:", err);
        toasts.add({ title: "Failed to check the changes for merge conflicts", variant: "error" });
        return;
      }
      if (selectedChatIdRef.current !== chatId) return;
      if (unresolved.length > 0) {
        setUnresolvedConflicts({ conflicts: unresolved, through });
        return;
      }
    }
    void handleMergeChanges(through);
  };

  // For the tray's Retry, which an accept performs.
  const acceptChangesRef = useRef(handleAcceptChanges);
  acceptChangesRef.current = handleAcceptChanges;

  // Merge mainline commits that landed after this chat's pins into the chat's uncommitted state
  // (see Overseer.updateChatFromMainline()). Offered when an accept comes back stale. Conflicts
  // are left inline as 3-way markers for the user (or their agent) to resolve; once the chat is
  // clean, accepting again is a plain fast-forward.
  const handleUpdateFromMainline = async () => {
    if (staleAcceptChatId === null) return;
    const chatId = staleAcceptChatId;
    setIsUpdatingFromMainline(true);
    try {
      const { conflictPaths } = await overseer.updateChatFromMainline(chatId);
      setStaleAcceptChatId(null);
      if (conflictPaths.length > 0) {
        toasts.add({
          title: `Updated this draft with the gadget's latest changes. ` +
            `${conflictPaths.length} ${conflictPaths.length === 1 ? "file has" : "files have"} ` +
            `conflicts marked in the code -- resolve them (or ask the agent to), then accept again.`,
          variant: "warning",
        });
      } else {
        toasts.add({
          title: "Updated this draft with the gadget's latest changes. Review and accept again.",
          variant: "success",
        });
      }
    } catch (err) {
      // The server refuses an update that needs a file too large to merge, in a message
      // naming the file and what to do about it (see Overseer.updateChatFromMainline()).
      console.error("Failed to update from mainline:", err);
      toasts.add({
        title: err instanceof Error && err.message
          ? err.message : "Failed to bring in the latest changes",
        variant: "error",
      });
    } finally {
      setIsUpdatingFromMainline(false);
    }
  };

  const handleFinalizeDraftChanges = async () => {
    if (selectedChatId === null) return;

    try {
      await overseer.finalizeChatDraft(selectedChatId);
      toasts.add({ title: "Changes saved", variant: "success" });
    } catch (err) {
      console.error("Failed to save changes:", err);
      toasts.add({ title: "Failed to save changes", variant: "error" });
    }
  };

  const handleDiscardDraftChanges = async () => {
    if (selectedChatId === null) return;

    try {
      // The destructive generation bump this causes prunes the buffered rows when its
      // metadata arrives (see the metadata handler).
      await overseer.discardChatDraftChanges(selectedChatId);
      toasts.add({ title: "Changes discarded", variant: "success" });
    } catch (err) {
      console.error("Failed to discard changes:", err);
      toasts.add({ title: "Failed to discard changes", variant: "error" });
    }
  };

  const handleDiscardPendingChanges = async () => {
    if (!discardChangesTarget) return;

    const target = discardChangesTarget;
    setDiscardingChangesChatIds((chatIds) => new Set(chatIds).add(target.chatId));
    try {
      // One call covers everything: live change rows are strictly newer than every materialized
      // message, so revertChanges(0) erases them along with the recorded batches (and a
      // rows-only revert degenerates to a draft discard server-side).
      await overseer.revertChanges(target.chatId, 0);
      setDiscardChangesTarget((current) =>
        current?.chatId === target.chatId ? null : current,
      );
      toasts.add({ title: "Pending changes discarded", variant: "success" });
    } catch (err) {
      console.error("Failed to discard pending changes:", err);
      // See handleRevertChanges: the server's refusals are instructive, so surface them.
      toasts.add({
        title: err instanceof Error && err.message
          ? err.message : "Failed to discard pending changes",
        variant: "error",
      });
    } finally {
      setDiscardingChangesChatIds((chatIds) => {
        const next = new Set(chatIds);
        next.delete(target.chatId);
        return next;
      });
    }
  };

  // Resolves an actionMessages location to the cached action message it points at (with its
  // containing message array, for copy-on-write patches). Undefined if the cache no longer holds
  // an action message there.
  const getCachedActionMessage = (location: { chatId: number; sequence: number }) => {
    const messages = cacheRef.current.messages.get(location.chatId);
    const msg = messages?.[location.sequence];
    return msg?.type === "action" ? { messages: messages!, msg } : undefined;
  };

  const applyActionLogUpdateToCachedMessages = (record: ActionLogEntry): boolean => {
    let changed = false;
    const locations = cacheRef.current.actionMessages.get(record.id);
    if (!locations) return false;

    for (const [key, location] of locations) {
      const cached = getCachedActionMessage(location);
      if (!cached || cached.msg.actionId !== record.id) {
        locations.delete(key);
        continue;
      }

      const nextMessages = [...cached.messages];
      nextMessages[location.sequence] = { ...cached.msg, actionLog: record };
      cacheRef.current.messages.set(location.chatId, nextMessages);
      changed = true;
    }

    if (locations.size === 0) cacheRef.current.actionMessages.delete(record.id);
    return changed;
  };

  const applyOptimisticActionState = (actionId: number, state: "approved" | "rejected"): boolean => {
    let changed = false;
    const locations = cacheRef.current.actionMessages.get(actionId);
    if (!locations) return false;

    for (const [key, location] of locations) {
      const cached = getCachedActionMessage(location);
      if (!cached || cached.msg.actionId !== actionId || !cached.msg.actionLog) {
        locations.delete(key);
        continue;
      }

      const nextMessages = [...cached.messages];
      nextMessages[location.sequence] = {
        ...cached.msg,
        actionLog: { ...cached.msg.actionLog, state, appliedAt: new Date() },
      };
      cacheRef.current.messages.set(location.chatId, nextMessages);
      changed = true;
    }

    if (locations.size === 0) cacheRef.current.actionMessages.delete(actionId);
    return changed;
  };

  const applyOptimisticHookEnabled = (actionId: number, enabled: boolean): boolean => {
    let changed = false;
    const locations = cacheRef.current.actionMessages.get(actionId);
    if (!locations) return false;

    for (const [key, location] of locations) {
      const cached = getCachedActionMessage(location);
      if (!cached || cached.msg.actionId !== actionId || cached.msg.actionLog?.type !== "bindHook") {
        locations.delete(key);
        continue;
      }

      const nextMessages = [...cached.messages];
      nextMessages[location.sequence] = {
        ...cached.msg,
        actionLog: { ...cached.msg.actionLog, enabled },
      };
      cacheRef.current.messages.set(location.chatId, nextMessages);
      changed = true;
    }

    if (locations.size === 0) cacheRef.current.actionMessages.delete(actionId);
    return changed;
  };

  // Handle reverting changes from a specific sequence number onward
  const handleRevertChanges = useCallback(async (revertFrom: number) => {
    if (selectedChatId === null) return;

    try {
      await overseer.revertChanges(selectedChatId, revertFrom);
      toasts.add({ title: "Draft rewound", variant: "success" });
    } catch (err) {
      console.error("Failed to rewind draft:", err);
      // The server's refusals here are instructive (e.g. a still-proposed update-from-mainline
      // batch can't be reverted), so surface them rather than a generic failure.
      toasts.add({
        title: err instanceof Error && err.message ? err.message : "Failed to rewind draft",
        variant: "error",
      });
    }
  }, [overseer, selectedChatId, toasts]);

  // Pending "always approve this type" confirmation, opened from a pending action card.
  const [autoApproveConfirm, setAutoApproveConfirm] = useState<
    { actionId: number; gatekeeperId: number; resourceTitle: string;
      actionKind: ActionKind; actionLabel: string } | null
  >(null);

  // Enable auto-approval of an action tag on its connection (gated by the confirm dialog). It
  // applies nothing pending now: a chat in Review applies what rules cover when its agent next
  // finishes a turn (see Overseer.setAutoApprovedActionKind()).
  const { alwaysApproveTag, isTagAutoApproved, forgetOptimisticTags } =
    useAlwaysApproveTag(overseer, setProcessingActions, autoApproval?.changed);

  const { resolveAction, creationAccountModal } =
    useResolveAction(overseer, setProcessingActions, (actionId, state) => {
      if (applyOptimisticActionState(actionId, state)) forceUpdate();
    });

  // What the workspace is waiting on, grouped by the resource it touches, for the tray above the
  // composer: what accepting the open chat applies, or, outside any chat, what no chat's accept
  // covers. The open chat's action messages mark which ones this conversation asked for.
  const { status: workspacePendingStatus, pending: workspacePending } = useActions(overseer);
  // An accept applies every request on its branch, so it waits until all of them are known and
  // shown: a partial or failed load would apply requests the user was never shown.
  const acceptBlocked = workspacePendingStatus === "ready" ? undefined
    : workspacePendingStatus === "error" ? PENDING_ERROR_COPY : PENDING_CHECKING_COPY;
  const openChatRequestIds = useMemo(() => chatRequestIds(currentMessages), [currentMessages]);
  const trayPending = useMemo(
    () => chatBranchPending(workspacePending, selectedChatId),
    [workspacePending, selectedChatId],
  );
  const unsavedResources = useMemo(() => unsavedConnections(workspacePending), [workspacePending]);
  const trayGroups = useMemo(
    () => pendingChangeGroups(trayPending, openChatRequestIds, !hasEarlierMessages),
    [trayPending, openChatRequestIds, hasEarlierMessages],
  );
  // What the open chat's accept applies, for its banner.
  const branchRequests = selectedChatId !== null ? pendingChangeEntries(trayGroups) : [];

  // The real rule list, not an inference from a request still being pending: a chat is accepted
  // automatically only when rules cover everything it would apply, so a covered request can sit
  // behind an uncovered one indefinitely.
  const {
    enabledRuleKeys,
    vendorIdByGatekeeper,
    refresh: refreshAutoApproval,
  } = useStandingRules(overseer, trayGroups.length > 0);
  const autoApproveReload = autoApproval?.reloadTrigger;
  // Re-read whenever a change settles anywhere in this view. The refreshed list is authoritative,
  // including about a rule someone has just turned off, so the optimistic overlay has nothing left
  // to add and must stop outranking it -- unless the read was overtaken or failed, which set
  // nothing: retiring the overlay against a list that never landed would read a just-enabled rule
  // as off.
  const rulesReadFor = useRef(autoApproveReload);
  useEffect(() => {
    if (autoApproveReload === rulesReadFor.current) return;
    rulesReadFor.current = autoApproveReload;
    void refreshAutoApproval().then(applied => {
      if (applied) forgetOptimisticTags();
    });
  }, [autoApproveReload, refreshAutoApproval, forgetOptimisticTags]);

  const autoApprovalRules: AutoApprovalRules = useMemo(() => ({
    // A rule enabled in this session counts before the catalog is re-read, so the affordance
    // disappears on the click rather than a round trip later.
    isEnabled: (gatekeeperId, tag) =>
      enabledRuleKeys.has(`${gatekeeperId}:${tag}`) || isTagAutoApproved(gatekeeperId, tag),
    restricted: restricted === true,
  }), [enabledRuleKeys, isTagAutoApproved, restricted]);

  // Vendor logos for the tray's group rows; a connection with no known vendor falls back to its
  // resource title's initial.
  const vendorBranding = useVendorBranding(authenticatedApi);

  // What each resource this chat created is, from the call that created it, for its card.
  const vendors = useGatekeeperVendors(authenticatedApi);
  const isOwnerOnlyConnectionRequest = useCallback(
    (msg: AiChatMessage & { type: "connectionRequest" }) => {
      const vendor = vendors.find((candidate) => candidate.id === msg.vendorId);
      return vendor
        ? findResourceType(vendor.supportedResources, msg.resourceTypeId, msg.resourceUrlPattern)?.ownerOnly === true
        : false;
    },
    [vendors],
  );
  const pendingOwnerOnlyRequest = currentMessages.find(
    (msg): msg is AiChatMessage & { type: "connectionRequest" } =>
      msg.type === "connectionRequest" && msg.state === "pending" && isOwnerOnlyConnectionRequest(msg),
  );
  const ownerOnlyConnectionWarning = useOverseerConnectWarning({
    overseer,
    viewerId: isCurrentUserConfirmed ? currentUser?.id : undefined,
    candidate: pendingOwnerOnlyRequest && {
      vendorId: pendingOwnerOnlyRequest.vendorId,
      resourceTypeId: pendingOwnerOnlyRequest.resourceTypeId,
      urlPattern: pendingOwnerOnlyRequest.resourceUrlPattern,
    },
    ownerOnly: pendingOwnerOnlyRequest !== undefined,
  });
  const createdResourceKinds = useMemo(() => {
    const kinds = new Map<WorkpieceId, CreatedResourceKind>();
    for (const msg of currentMessages) {
      if (msg.type !== "message") continue;
      for (const call of msg.toolCalls ?? []) {
        if (call.toolName !== "createExternalResource" || !call.output) continue;
        const vendor = vendors.find((candidate) => candidate.id === call.input.vendorId);
        kinds.set(call.output.gatekeeperId, {
          vendorId: call.input.vendorId,
          vendorName: vendor?.description.displayName,
          typeTitle: vendor && findResourceType(
            vendor.supportedResources, call.input.resourceTypeId, call.input.resourceUrlPattern)?.title,
        });
      }
    }
    return kinds;
  }, [currentMessages, vendors]);

  const trayActions = useMemo(() => ({
    processing: processingActions,
    onApprove: (entry: PendingChange) => void resolveAction(entry, "approve"),
    onReject: (entry: PendingChange) => void resolveAction(entry, "deny"),
    onAlwaysApprove: (entry: PendingChange) => {
      if (!entry.description.actionKind) return;
      setAutoApproveConfirm({
        actionId: entry.id,
        gatekeeperId: entry.gatekeeperId,
        resourceTitle: entry.resourceTitle,
        actionKind: entry.description.actionKind,
        actionLabel: entry.description.actionKind.label,
      });
    },
    onManageRules: () => onViewActivity?.("auto"),
    canApprove: (entry: PendingChange) => canApproveAlone(entry, unsavedResources),
    // A chat's other requests apply only with its accept, which resumes at the failed one.
    onRetry: (entry: PendingChange) => {
      const target = retryTarget(entry, trayPending);
      if (target) {
        void resolveAction(target, "approve");
      } else {
        acceptChangesRef.current();
      }
    },
  }), [processingActions, resolveAction, unsavedResources, onViewActivity, trayPending]);

  // The queue belongs to the workspace, not to whichever conversation happens to be open, so it
  // docks above the new-chat composer as well as the in-chat one. Going back to the conversation
  // list otherwise hid an outstanding queue, and a request from a hook or a scheduled task --
  // which belongs to no conversation at all -- reached that screen only through Activity.
  //
  // In a chat it lists the chat's code changes too, a row per gadget or worktree. The chat's
  // proposed workpieces also name a gatekeeper it changes a binding of, such as an agent
  // spawner's, which has no code to open, so only known gadgets and worktrees get a row.
  const trayCodeChanges = selectedChatId === null || currentChatMetadata?.id !== selectedChatId
    ? []
    : (currentChatMetadata.proposedChangeWorkpieces ?? []).flatMap((workpieceId) => {
      const workpiece = workpieceOf(workpieceId);
      return workpiece ? [{ workpieceId, title: workpiece.title, type: workpiece.type }] : [];
    });
  const loadActionCard = useCallback(
    (actionId: number) => renderActionCardFor(overseer, actionId),
    [overseer],
  );
  const workspaceTray = trayGroups.length === 0 && trayCodeChanges.length === 0 ? null : (
    <PendingChangesTray
      groups={trayGroups}
      code={{ changes: trayCodeChanges, onOpen: onOpenWorkpieceCode }}
      rules={autoApprovalRules}
      vendorIdByGatekeeper={vendorIdByGatekeeper}
      vendorBranding={vendorBranding}
      actions={trayActions}
      loadActionCard={loadActionCard}
      // Of the oldest request, which is the one approved first.
      previewFor={group => {
        const key = previewKey(previewOf(group.gatekeeperId, group.entries[0]));
        const preview = connectionPreviews?.offered.find(offered => previewKey(offered) === key);
        return preview && { title: preview.title, onOpen: () => connectionPreviews?.onOpen(preview) };
      }}
    />
  );

  // Outside any chat, the tray holds the requests no chat made that are waiting (while the
  // workspace has read restricted data, or behind one left from before they applied at once or
  // one that failed), and this bar under it accepts or discards them, as a chat's bar does the
  // chat's.
  const stagingBar = selectedChatId === null && trayPending.length > 0
    ? <StagedChangesBar overseer={overseer} requests={trayPending} blocked={acceptBlocked} />
    : null;

  // The gadget's own code draft, docked under the tray. Accepting always merges everything the
  // chat proposes (drafts swept in, no partial accepts -- see Overseer.mergeChanges()), so the
  // bar needs no accept cut of its own. Discard-all still uses sequence zero, which covers every
  // batch including the compacted prefix's.
  //
  // `isTop` rather than a `first:` variant: the composer card renders its attachment-drag overlay
  // ahead of this slot, so :first-child is not ours to claim whenever a file is being dragged.
  const renderCodeDraftBar = (chat: AiChatMetadata, isTop: boolean) => {
    const isDiscardingChanges = discardingChangesChatIds.has(chat.id);
    const changesActionsDisabled = isAgentActive || isDiscardingChanges;
    // The kernel refuses an accept while the agent's turn is stopped on a decision, which would
    // resume the turn in the middle of the accept. Discarding rejects an awaited request too.
    const awaitingDecision = chat.awaitingDecision === true;
    // A chat in Fork shows the bar from the start, so the user sees its changes are held before
    // there are any.
    const nothingHeld = !chatHasProposedChanges(chat) && !hasPendingBlueprintProposal &&
      branchRequests.length === 0 && (chat.pendingActions ?? 0) === 0;
    // In Auto, the end of a turn accepts what the agent changed unless something needs the user,
    // so while the turn runs the buttons wait until something does: a request its author did not
    // judge auto-approvable, or one no chat made, which no automatic accept applies. A turn that
    // stopped or failed accepts nothing, so once the agent is idle they are offered again.
    const acceptsItself = openChatMode === "auto" && isAgentActive &&
      !branchRequests.some((entry) => needsReview(entry) || branchChatId(entry) === undefined);
    return (
      <div className={`themed-surface-inset relative flex items-center gap-2 overflow-hidden border-b border-kumo-line bg-kumo-elevated px-3.5 py-2 ${isTop ? "rounded-t-[calc(1rem-1px)]" : ""}`}>
        <span className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-kumo-brand/40 to-transparent" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium leading-4 tracking-[-0.2px] text-kumo-default">
          {nothingHeld ? "No pending changes" : "Pending changes"}
          {acceptsItself && !nothingHeld && (
            <span className="font-normal text-kumo-inactive">
              {" · accepted when the agent finishes"}
            </span>
          )}
        </span>
        {!acceptsItself && (
          <>
            <DiscardPendingChangesPopover
              open={discardChangesTarget?.chatId === chat.id}
              disabled={changesActionsDisabled || nothingHeld}
              isDiscarding={isDiscardingChanges}
              onOpenChange={(open) => {
                if (isDiscardingChanges) return;
                setDiscardChangesTarget(open ? { chatId: chat.id } : null);
              }}
              onConfirm={handleDiscardPendingChanges}
            />
            <Tooltip content={isAgentActive
              ? "Wait for the agent to finish before accepting changes."
              : isDiscardingChanges
                ? "Wait for pending changes to finish discarding."
                : awaitingDecision
                  ? "Decide what the agent is waiting on first."
                  : acceptBlocked ?? (branchRequests.length > 0
                    ? "Apply the requests above, then keep any code changes as the gadget's current version."
                    : "Keep this draft and make it the gadget's current version.")} asChild>
              <span className="inline-flex flex-shrink-0 [&>button:disabled]:pointer-events-none">
                <WorkshopButton
                  disabled={nothingHeld || changesActionsDisabled || awaitingDecision ||
                    acceptBlocked !== undefined}
                  onClick={() => { void handleAcceptChanges(); }}
                  tone="primary"
                  className="!h-7 !cursor-pointer !rounded-md !border-transparent !shadow-none gap-1 text-[12px]"
                >
                  <Check size={11} weight="bold" />
                  Accept changes
                </WorkshopButton>
              </span>
            </Tooltip>
          </>
        )}
      </div>
    );
  };

  // Handle enabling/disabling a bound hook from the chat thread.
  const handleToggleHook = async (actionId: number, hookId: number, enabled: boolean) => {
    setProcessingActions((prev) => new Set(prev).add(actionId));
    if (applyOptimisticHookEnabled(actionId, enabled)) forceUpdate();
    try {
      if (enabled) {
        await overseer.enableHook(hookId);
      } else {
        await overseer.disableHook(hookId);
      }
    } catch (err) {
      console.error("Failed to toggle hook:", err);
      toasts.add(hookToggleFailureToast(enabled, err));
      // Revert the optimistic update.
      if (applyOptimisticHookEnabled(actionId, !enabled)) forceUpdate();
    } finally {
      setProcessingActions((prev) => {
        const next = new Set(prev);
        next.delete(actionId);
        return next;
      });
    }
  };

  // Open the gatekeeper modal pre-seeded with the agent's requested vendor/resource.
  const handleAcceptConnection = (msg: AiChatMessage & { type: "connectionRequest" }) => {
    setConnectionAccept({
      requestId: msg.requestId,
      card: { chatId: msg.chatId, sequence: msg.sequence },
      vendorId: msg.vendorId,
      resourceUrl: msg.resourceUrl,
      resourceUrlPattern: msg.resourceUrlPattern,
      resourceTypeId: msg.resourceTypeId,
    });
  };

  // Closes the accept-flow modal if it is still on this request, and not on one opened since.
  const closeConnectionAccept = (requestId: string | undefined) =>
    setConnectionAccept((current) => (current?.requestId === requestId ? null : current));

  // Invoked by the accept-flow GatekeeperModal once the user has connected + configured a resource,
  // with the request the modal showed when they did. The gatekeeper is bound into no gadget;
  // finalizing the request surfaces it to the agent as a binding in the chat's env, under the name
  // the agent chose when it made the request (the agent wires it into a gadget itself if that
  // gadget's code needs it).
  const handleConnectionCreated = async (
    accept: typeof connectionAccept,
    gk: RpcStub<GatekeeperClient<any>>,
    gatekeeperId: WorkpieceId,
  ) => {
    if (!accept) {
      gk[Symbol.dispose]();
      return;
    }
    const session = overseer;
    let deferred = false;
    setProcessingConnections((prev) => new Set(prev).add(accept.requestId));
    try {
      await session.acceptConnectionRequest(accept.requestId, { gatekeeperId });
      closeConnectionAccept(accept.requestId);
    } catch (err) {
      if (isCuredByReplacementSession(err)) {
        console.debug("Accepting the connection request once the session is replaced:", err);
        closeConnectionAccept(accept.requestId);
        deferred = true;
      } else {
        console.error("Failed to finalize connection:", err);
        toasts.add({ title: "Failed to add connection", variant: "error" });
      }
    } finally {
      gk[Symbol.dispose]();
      setProcessingConnections((prev) => {
        const next = new Set(prev);
        next.delete(accept.requestId);
        return next;
      });
    }
    if (deferred) {
      deferConnectionAccept({ requestId: accept.requestId, gatekeeperId, card: accept.card, session });
    }
  };

  const handleDenyConnection = async (requestId: string) => {
    setProcessingConnections((prev) => new Set(prev).add(requestId));
    try {
      await overseer.denyConnectionRequest(requestId);
      // If the accept modal happens to be open for this same request, close it.
      if (connectionAcceptRef.current?.requestId === requestId) {
        setConnectionAccept(null);
      }
    } catch (err) {
      console.error("Failed to deny connection:", err);
      toasts.add({ title: "Failed to deny connection", variant: "error" });
    } finally {
      setProcessingConnections((prev) => {
        const next = new Set(prev);
        next.delete(requestId);
        return next;
      });
    }
  };

  const toggleToolCallExpansion = useCallback((expansionKey: string) => {
    setExpandedToolCalls((prev) => {
      const next = new Set(prev);
      if (next.has(expansionKey)) {
        next.delete(expansionKey);
      } else {
        next.add(expansionKey);
      }
      return next;
    });
  }, []);

  const toggleShowThinkingTraces = useCallback(() => {
    setShowThinkingTraces((prev) => {
      const next = !prev;
      persistShowThinkingTraces(next);
      return next;
    });
  }, []);

  // Toggle action description expansion
  const toggleActionExpansion = (actionId: number) => {
    setExpandedActions((prev) => {
      const next = new Set(prev);
      if (next.has(actionId)) {
        next.delete(actionId);
      } else {
        next.add(actionId);
      }
      return next;
    });
  };


  // Compaction summaries are collapsed by default: the marker answers where the cut fell, and the
  // summary is there for anyone who wants to see what the model was left with.
  const toggleCompactionSummary = (to: number) => {
    setExpandedCompactions((prev) => {
      const next = new Set(prev);
      if (next.has(to)) next.delete(to); else next.add(to);
      return next;
    });
  };

  // Toggle error message expansion
  const toggleErrorExpansion = (messageKey: string) => {
    setExpandedErrors((prev) => {
      const next = new Set(prev);
      if (next.has(messageKey)) {
        next.delete(messageKey);
      } else {
        next.add(messageKey);
      }
      return next;
    });
  };

  // Handle retrying the agent after an error
  const handleRetry = async () => {
    if (
      selectedChatId === null ||
      selectedModel === null
    ) {
      return;
    }

    try {
      await overseer.retryAgent(selectedChatId, selectedModel);
    } catch (err) {
      console.error("Failed to retry agent:", err);
      toasts.add({
        title: "Failed to retry agent",
        description: rpcFailureDescription(err),
        variant: "error",
      });
    }
  };

  const handleCopyMessage = useCallback(async (message: string) => {
    const ok = await copyToClipboard(message);
    toasts.add({
      title: ok ? "Copied message" : "Unable to copy message",
      variant: ok ? "success" : "error",
    });
  }, [toasts]);

  const lastDurablePendingChange = useMemo(
    () => {
      for (let i = currentMessages.length - 1; i >= 0; i--) {
        const msg = currentMessages[i];
        if (
          msg.type === "changes" &&
          messageStates.changeStatus.get(msg.sequence) === "pending"
        ) {
          return msg;
        }
      }

      return null;
    },
    [currentMessages, messageStates],
  );

  // A blueprint proposal of a release the gadget's history already holds writes no commit and
  // pins nothing, and so is not among the chat's proposedChangeWorkpieces. Its record in the log
  // is then all that says the chat has something to accept or discard (see
  // AiChatMessageBody.blueprintMerges).
  //
  // TODO: Only the loaded pages of history are looked through. A chat reopened after a
  // compaction loads what follows the checkpoint, so such a proposal recorded before it gets
  // no accept or discard until the user scrolls back that far. The fix is the one described
  // at listConflictedFiles(): the checkpoint carrying the pending merge records.
  const hasPendingBlueprintProposal = useMemo(
    () => currentMessages.some((msg) =>
      msg.type === "changes" &&
      (msg.blueprintMerges?.length ?? 0) > 0 &&
      messageStates.changeStatus.get(msg.sequence) === "pending"),
    [currentMessages, messageStates],
  );

  // Track the last visible agent message in each completed turn. This keeps hover actions like
  // copy/timestamp on the final response instead of repeating them for every streamed step.
  const completedAgentTurnMessageSeqs = useMemo(() => {
    const out = new Set<number>();
    let lastAgentMessageSeq: number | null = null;

    for (const m of currentMessages) {
      if (m.type !== "message") continue;
      if (m.author.type === "user") {
        if (lastAgentMessageSeq !== null) out.add(lastAgentMessageSeq);
        lastAgentMessageSeq = null;
      } else if (!isEmptyAssistantMessage(m)) {
        lastAgentMessageSeq = m.sequence;
      }
    }

    if (!isAgentActive && lastAgentMessageSeq !== null) {
      out.add(lastAgentMessageSeq);
    }

    return out;
  }, [currentMessages, isAgentActive]);

  const latestCompletedAgentTurnMessageSeq = useMemo(() => {
    let latest: number | null = null;
    for (const sequence of completedAgentTurnMessageSeqs) {
      if (latest === null || sequence > latest) latest = sequence;
    }
    return latest;
  }, [completedAgentTurnMessageSeqs]);

  // The current epoch's opening sequence (see ChatCodeBase.epoch), zero when the epoch spans the
  // whole chat. A *pending* changes message before it exists only in chats converted from
  // pre-git storage -- its content rides the conversion boundary's collapsed change, and the
  // server refuses to revert it individually -- so no per-message discard affordance is offered
  // below the epoch. (In merge-opened epochs every pre-epoch change is already merged, so the
  // cutoff changes nothing there.)
  const chatEpoch = currentChatMetadata?.codeBase?.epoch ?? 0;

  const pendingChangeByTurnItemSeq = useMemo(() => {
    const out = new Map<number, PendingTurnChanges>();
    let lastAgentMessageSeq: number | null = null;
    let lastVisibleWorkSeq: number | null = null;
    let pendingTurnChanges: PendingTurnChanges | null = null;
    let pendingTurnAnchorSeq: number | null = null;

    const currentAnchorSeq = () => lastAgentMessageSeq ?? lastVisibleWorkSeq;

    const attachPendingTurnChanges = () => {
      if (!pendingTurnChanges) return;

      const anchorSeq = currentAnchorSeq();
      if (anchorSeq === null) return;

      if (pendingTurnAnchorSeq !== null && pendingTurnAnchorSeq !== anchorSeq) {
        out.delete(pendingTurnAnchorSeq);
      }

      out.set(anchorSeq, pendingTurnChanges);
      pendingTurnAnchorSeq = anchorSeq;
    };

    const resetTurn = () => {
      lastAgentMessageSeq = null;
      lastVisibleWorkSeq = null;
      pendingTurnChanges = null;
      pendingTurnAnchorSeq = null;
    };

    for (const m of currentMessages) {
      if (m.type === "message") {
        if (m.author.type === "user") {
          resetTurn();
        } else if (!isEmptyAssistantMessage(m)) {
          lastAgentMessageSeq = m.sequence;
          lastVisibleWorkSeq = m.sequence;
          attachPendingTurnChanges();
        }
        continue;
      }

      if (isAgentObservationMessage(m) || m.type === "useGadget") {
        lastVisibleWorkSeq = m.sequence;
        attachPendingTurnChanges();
        continue;
      }

      if (m.type === "changes" && m.author.type === "user") {
        resetTurn();
        continue;
      }

      if (
        m.type === "changes" &&
        m.author.type !== "user" &&
        m.sequence >= chatEpoch &&
        (messageStates.changeStatus.get(m.sequence) ?? "pending") === "pending" &&
        !recordsOnlyWorktreeCreations(m)
      ) {
        const created = createdWorkpiecesOf(m);
        pendingTurnChanges = pendingTurnChanges === null
          ? { revertFrom: m.sequence, through: m.sequence, createdWorkpieces: created }
          : {
              revertFrom: pendingTurnChanges.revertFrom,
              through: m.sequence,
              createdWorkpieces: [...pendingTurnChanges.createdWorkpieces, ...created],
            };
        attachPendingTurnChanges();
      }
    }

    return out;
  }, [currentMessages, messageStates, chatEpoch]);

  // Accepted creations remain in the transcript; reverted gadget creations disappear, while
  // worktrees survive every revert, so their cards stay.
  const createdWorkpiecesByTurnItemSeq = useMemo(() => {
    const out = new Map<number, CreatedWorkpieceCardInfo[]>();
    let lastAgentMessageSeq: number | null = null;
    let lastVisibleWorkSeq: number | null = null;
    let creations: CreatedWorkpieceCardInfo[] = [];
    let creationAnchorSeq: number | null = null;

    const currentAnchorSeq = () => lastAgentMessageSeq ?? lastVisibleWorkSeq;

    const attachCreations = () => {
      if (creations.length === 0) return;
      const anchorSeq = currentAnchorSeq();
      if (anchorSeq === null) return;
      if (creationAnchorSeq !== null && creationAnchorSeq !== anchorSeq) {
        out.delete(creationAnchorSeq);
      }
      out.set(anchorSeq, creations);
      creationAnchorSeq = anchorSeq;
    };

    const resetTurn = () => {
      lastAgentMessageSeq = null;
      lastVisibleWorkSeq = null;
      creations = [];
      creationAnchorSeq = null;
    };

    for (const m of currentMessages) {
      if (m.type === "slashCommand" || m.type === "merge" || m.type === "revert") {
        resetTurn();
        continue;
      }

      if (m.type === "message") {
        if (m.author.type === "user") {
          resetTurn();
        } else if (!isEmptyAssistantMessage(m)) {
          lastAgentMessageSeq = m.sequence;
          lastVisibleWorkSeq = m.sequence;
          attachCreations();
        }
        continue;
      }

      if (isAgentObservationMessage(m) || m.type === "useGadget") {
        lastVisibleWorkSeq = m.sequence;
        attachCreations();
        continue;
      }

      if (m.type !== "changes") continue;
      if (m.author.type === "user") {
        resetTurn();
        continue;
      }

      const status = messageStates.changeStatus.get(m.sequence) ?? "pending";
      if (!(m.createdGadgets || m.createdWorktrees)) continue;
      creations = [
        ...creations,
        ...(status === "reverted" ? [] : m.createdGadgets ?? []).map(({ gadgetId, title }): CreatedWorkpieceCardInfo => ({
          type: "gadget",
          workpieceId: gadgetId,
          title,
          isPending: status === "pending",
          output: outputOfWorkpiece(gadgetId),
        })),
        ...(m.createdWorktrees ?? []).map(({ worktreeId, title }): CreatedWorkpieceCardInfo => ({
          type: "worktree",
          workpieceId: worktreeId,
          title,
        })),
      ];
      attachCreations();
    }

    return out;
  }, [currentMessages, messageStates, outputOfWorkpiece]);

  const renderActionCard = (msg: ActionChatMessage) => {
    const log = msg.actionLog;
    if (!log) return null;

    const isAct = log.type === "action";
    const state = log.state;
    const open = expandedActions.has(msg.actionId);
    const isProc = processingActions.has(msg.actionId);
    const safeResourceUrl = safeExternalUrl(log.resourceUrl);

    if (log.type === "action" && log.creation) {
      const kind = log.gatekeeperId === undefined
        ? undefined : createdResourceKinds.get(log.gatekeeperId);
      return (
        <CreatedResourceCard
          creation={log}
          kind={kind}
          branding={kind && vendorBranding.get(kind.vendorId)}
          processing={isProc}
          onSave={() => void resolveAction(log, "approve")}
          onDeny={() => void resolveAction(log, "deny")}
        />
      );
    }

    if (log.type === "bindHook") {
      const isDeleted = log.hookId === undefined;
      const stateLabel = isDeleted
        ? "Deleted"
        : log.enabled
          ? "Enabled"
          : "Disabled";
      const stateLabelCls = isDeleted
        ? "text-kumo-inactive"
        : log.enabled
          ? "text-kumo-success"
          : "text-kumo-subtle";

      return (
        <div className="group/work max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
          <div className="rounded-2xl border border-kumo-line bg-kumo-base px-4 py-3">
            <div className="flex items-start gap-3">
              <GatekeeperIcon
                fallbackText={log.resourceTitle}
                className="h-9 w-9 flex-shrink-0 rounded-lg"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="font-medium text-kumo-default">
                    Hook: {log.description.title}
                  </span>
                  <span className={`text-[12px] font-medium ${stateLabelCls}`}>
                    {stateLabel}
                  </span>
                </div>
                {log.description.description && (
                  <div className={`mt-1 text-[13px] leading-[18px] text-kumo-subtle ${styles.markdownContent}`}>
                    <MarkdownMessage message={log.description.description} />
                  </div>
                )}
                {log.resourceTitle && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-4 text-kumo-inactive">
                    <span className="min-w-0 truncate">
                      {safeResourceUrl ? (
                        <a
                          href={safeResourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {log.resourceTitle}
                        </a>
                      ) : (
                        log.resourceTitle
                      )}
                    </span>
                  </div>
                )}
              </div>
              {!isDeleted && (
                <div className="ml-3 flex flex-shrink-0 items-center self-center">
                  <HookToggle
                    hookTitle={log.description.title}
                    enabled={log.enabled}
                    pending={isProc}
                    onToggle={(enabled) => handleToggleHook(msg.actionId, log.hookId!, enabled)}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      );
    }

    if (!isAct) {
      const metadata = log.resourceTitle;

      return (
        <div className="group/work max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
          <button
            type="button"
            onClick={() => toggleActionExpansion(msg.actionId)}
            className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-1.5 py-1 text-left transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.995]"
            aria-expanded={open}
          >
            <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center">
              <WorkIcon Icon={MagnifyingGlass} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate">{log.description.title}</span>
                <CaretRight
                  size={13}
                  weight="bold"
                  className={`flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out ${open ? "rotate-90" : ""}`}
                />
              </span>
              {metadata && (
                <span className="mt-1 block truncate text-[12px] leading-4 text-kumo-inactive">
                  {metadata}
                </span>
              )}
            </span>
          </button>
          {open && (
            <div className="themed-surface-inset ml-8 mt-1 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3 text-[13px] leading-[19px] text-kumo-subtle">
              <ObservationDetails observation={{ ...msg, actionLog: log }} />
            </div>
          )}
        </div>
      );
    }

    const isPending = state === "pending";
    const isApproved = state === "approved";
    const isRejected = state === "rejected";
    // A blocking (awaitDecision) pending action suspends the agent turn and blocks the composer, so
    // present it as a prominent callout with its details expanded by default.
    const isBlocking = isPending && log.description.awaitDecision === true;
    // One accepted on a resource that is still unsaved waits for the resource to be saved, which
    // its creation's card (CreatedResourceCard) offers once that is accepted too.
    const unsaved = isPending && awaitsSave(log, unsavedResources);
    // One accepted while its resource was unsaved, still pending once it is saved, is what a save
    // that did not finish left: held in staging, where it is retried on its own.
    const heldAfterSave = isPending && !unsaved && log.accepted !== undefined;
    const saveError = heldAfterSave ? log.applyError : undefined;
    // Why the last attempt to apply it failed. Shown beside every Deny: one whose outcome is
    // unknown may have been applied anyway.
    const failure = isPending ? log.applyError : undefined;
    // Every other pending request applies when its chat's changes are accepted, so it reads as
    // pending until then, and can only be denied on its own. The tray above the composer lists
    // them all, grouped by resource.
    const awaitsAccept = isPending && !isBlocking && !unsaved && !heldAfterSave;
    // The blocking callout is never collapsed: its description is the thing the user has to read
    // in order to answer it, so hiding it behind a disclosure would just add a step before the
    // decision -- and leave Approve in the header of a card showing nothing. Everything else is
    // history or a trace, and collapses so a long thread stays scannable.
    const showDescription = isBlocking || open;
    const metadata = log.resourceTitle;
    const stateLabel = isApproved
      ? "Approved"
      : isRejected
        ? "Denied"
        : saveError
          ? "Save did not finish"
          : heldAfterSave ? "Accepted" : null;
    const stateLabelCls = isRejected || saveError
      ? "text-kumo-danger"
      : "text-kumo-inactive";
    // Auto-approval target: offer "Always approve this type" on the blocking callout (the tray
    // offers it for the rest) where a rule could apply this kind of action: not one waiting on
    // its resource's save, nor one staging holds. Same check the tray makes, against the same rule
    // list -- a request a rule already covers can still be pending, behind one no rule covers, and
    // offering a rule that exists would do nothing.
    const autoApproveTarget =
      isBlocking && !unsaved && !heldAfterSave &&
      log.gatekeeperId !== undefined && log.description.actionKind !== undefined &&
      canOfferAlwaysApprove(
        { gatekeeperId: log.gatekeeperId, description: log.description }, autoApprovalRules)
        ? {
            actionId: msg.actionId,
            gatekeeperId: log.gatekeeperId,
            resourceTitle: log.resourceTitle,
            actionKind: log.description.actionKind,
            actionLabel: log.description.actionKind.label,
          }
        : undefined;
    // While restricted the notices and the request follow the controls in DOM order, so the
    // approve/deny buttons name them as their description. Ids derive from the action id: this is
    // a render closure, not a component, so useId is unavailable, and one card renders per action.
    // Only while the request is on screen: the controls name it as their description.
    const restrictedReview = restricted && isPending && showDescription;
    const noticeId = `action-${msg.actionId}-restricted-notice`;
    const requestId = `action-${msg.actionId}-request`;
    const fieldsId = `action-${msg.actionId}-fields`;
    const incompleteId = `action-${msg.actionId}-incomplete-notice`;
    const hasFields = entryFields(log).length > 0;
    const incomplete = isPending && isDescriptionIncomplete(log);
    const describedBy = restrictedReview
      ? [
        noticeId,
        requestId,
        ...(hasFields ? [fieldsId] : []),
        ...(incomplete ? [incompleteId] : []),
      ].join(" ")
      : undefined;

    const actionControls = isPending ? (
      <>
        {autoApproveTarget && (
          <Tooltip content="Always approve this type of action on this connection, without future prompts." asChild>
            <span className="flex">
              <AlwaysApproveButton
                onClick={() => setAutoApproveConfirm(autoApproveTarget)}
                disabled={isProc}
              />
            </span>
          </Tooltip>
        )}
        <ResolveButton
          tone="deny"
          onClick={() => void resolveAction(log, "deny")}
          disabled={isProc}
          describedBy={describedBy}
        />
        {!awaitsAccept && !unsaved && (!failure || failure.retryable) && (
          <ResolveButton
            tone="approve"
            label={failure ? "Retry" : undefined}
            variant={isBlocking ? "filled" : "quiet"}
            onClick={() => void resolveAction(log, "approve")}
            disabled={isProc}
            describedBy={describedBy}
          />
        )}
      </>
    ) : null;

    // Resource label, shown at the top of the blocking callout and at the bottom of the subtle
    // inline row.
    const resourceMeta = metadata ? (
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-4 text-kumo-inactive">
        {log.resourceTitle && (
          <span className="min-w-0 truncate">
            {safeResourceUrl ? (
              <a
                href={safeResourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline"
                onClick={(e) => e.stopPropagation()}
              >
                {log.resourceTitle}
              </a>
            ) : (
              log.resourceTitle
            )}
          </span>
        )}
      </div>
    ) : null;

    const canPreviewCard = !restricted && isPending && log.creation === undefined;
    // A blocking (awaitDecision) action suspends the agent turn, so present it as a prominent
    // callout laid out like the connection-request card: a permissions icon, title + resource +
    // details, and the approve/deny actions.
    if (isBlocking) {
      const blockingExactRequest = (
        <>
          <div id={requestId} className={`chat-panel mt-1 pr-1 text-[13px] leading-[18px] text-kumo-subtle ${restricted ? "" : "max-h-[200px] overflow-y-auto"} ${styles.markdownContent}`}>
            <MarkdownMessage message={log.description.description} />
          </div>
          {hasFields && (
            <div id={fieldsId} className={`chat-panel mt-2 pr-1 ${restricted ? "" : "max-h-[360px] overflow-y-auto"}`}>
              <ActionFields fields={entryFields(log)} uncapped={restricted} />
            </div>
          )}
        </>
      );
      return (
        <div className="group/work max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
          <div className="rounded-2xl border border-kumo-brand/40 bg-kumo-brand/10 px-4 py-3">
            <div className="flex items-start gap-3">
              <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-kumo-tint text-kumo-brand" aria-hidden="true">
                <ShieldCheck size={20} weight="fill" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="min-w-0 truncate font-medium text-kumo-default">
                    {log.description.title}
                  </span>
                  {resourceMeta}
                </div>
                {restricted && <RestrictedApprovalNotice id={noticeId} className="mt-2" />}
                {canPreviewCard ? (
                  <ActionCardPreview
                    actionId={msg.actionId}
                    title={log.description.title}
                    active={true}
                    loadActionCard={loadActionCard}
                    exactRequest={blockingExactRequest}
                    className="mt-2"
                  />
                ) : blockingExactRequest}
                {incomplete && <IncompleteDescriptionNotice id={incompleteId} className="mt-2" />}
                {failure && (
                  <p role="alert" className="m-0 mt-2 text-[12px] leading-4 break-words text-kumo-danger">
                    Could not apply: {failure.message}
                    {failure.outcomeUnknown && ` ${OUTCOME_UNKNOWN_COPY}`}
                  </p>
                )}
              </div>
              <div className="ml-3 flex flex-shrink-0 items-center gap-1 self-center">
                {actionControls}
              </div>
            </div>
          </div>
        </div>
      );
    }

    const titleIcon = (
      <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center" aria-hidden="true">
        {isPending ? (
          <span className="h-1.5 w-1.5 rounded-full bg-kumo-brand" />
        ) : (
          <WorkIcon Icon={LinkSimple} />
        )}
      </span>
    );

    return (
      <div className="group/work max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => toggleActionExpansion(msg.actionId)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-1.5 py-1 text-left transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none"
            aria-expanded={open}
          >
            {titleIcon}
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 truncate">{log.description.title}</span>
              {stateLabel && (
                <span className={`flex-shrink-0 text-[12px] font-medium ${stateLabelCls}`}>
                  {stateLabel}
                </span>
              )}
              <CaretRight
                size={13}
                weight="bold"
                className={`flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out ${open ? "rotate-90" : ""}`}
              />
            </span>
          </button>
          {/* Only reached when the tray could not load its queue, or loaded it without this
              request: the cases a non-blocking request still has to be answered here. */}
          {actionControls && (
            <div className="flex flex-shrink-0 items-center gap-1">{actionControls}</div>
          )}
        </div>
        {failure && (
          <p role="alert" className="m-0 ml-8 text-[12px] leading-4 break-words text-kumo-danger">
            Could not apply: {failure.message}
            {failure.outcomeUnknown && ` ${OUTCOME_UNKNOWN_COPY}`}
          </p>
        )}
        {showDescription && (
          <div className="themed-surface-inset ml-8 mt-1 space-y-1.5 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3 text-[13px] leading-[19px] tracking-[-0.25px] text-kumo-subtle">
            {restrictedReview && <RestrictedApprovalNotice id={noticeId} />}
            {canPreviewCard ? (
              <ActionCardPreview
                actionId={msg.actionId}
                title={log.description.title}
                active={true}
                loadActionCard={loadActionCard}
                exactRequest={(
                  <>
                    <div id={requestId} className={`chat-panel pr-1 max-h-[200px] overflow-y-auto ${styles.markdownContent}`}>
                      <MarkdownMessage message={log.description.description} />
                    </div>
                    {hasFields && (
                      <div id={fieldsId} className="chat-panel mt-1.5 pr-1 max-h-[360px] overflow-y-auto">
                        <ActionFields fields={entryFields(log)} uncapped={false} />
                      </div>
                    )}
                  </>
                )}
              />
            ) : (
              <>
                <div id={requestId} className={`chat-panel pr-1 ${restrictedReview ? "" : "max-h-[200px] overflow-y-auto"} ${styles.markdownContent}`}>
                  <MarkdownMessage message={log.description.description} />
                </div>
                {hasFields && (
                  <div id={fieldsId} className={`chat-panel pr-1 ${restrictedReview ? "" : "max-h-[360px] overflow-y-auto"}`}>
                    <ActionFields fields={entryFields(log)} uncapped={restrictedReview} />
                  </div>
                )}
              </>
            )}
            {incomplete && <IncompleteDescriptionNotice id={incompleteId} />}
            {resourceMeta}
          </div>
        )}
      </div>
    );
  };

  // ─── sidebar list content (reused in both modes) ──────────────────────────
  const chatListPanel = (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Chat list header — Chats and Agents as peers */}
      <div className="flex h-12 flex-shrink-0 items-center border-b border-kumo-line px-3">
        <ChatListTabs
          tab={listTab}
          onTabChange={(next) => {
            setListTab(next);
            if (next === "chats") setAgentScreen(null);
          }}
          attention={agentAttention}
        />
      </div>
      {/* Chat list */}
      <div
        ref={restoreChatListScroll}
        onScroll={(e) => { chatListScrollTopRef.current = e.currentTarget.scrollTop; }}
        className="chat-panel flex-1 overflow-y-auto bg-kumo-base p-3"
      >
        {!chatListReady ? (
          <div className="flex items-center justify-center py-10">
            <div className="w-5 h-5 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
          </div>
        ) : listTab === "agents" ? (
          agents.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-[13px] leading-[18px] text-kumo-inactive">
                No agents have run yet
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {agents.map((agent) => (
                <AgentListRow
                  key={agent.key}
                  agent={agent}
                  now={chatListNow}
                  expanded={openAgents.has(agent.key)}
                  onToggle={() => setOpenAgents((open) => {
                    const next = new Set(open);
                    if (!next.delete(agent.key)) next.add(agent.key);
                    return next;
                  })}
                  onOpenAgent={() => setAgentScreen({ key: agent.key, overChatId: selectedChatId })}
                  workspaceId={workspaceId}
                  overseer={overseer}
                  pendingForRun={pendingForRun}
                  restricted={restricted === true}
                  selectedChatId={selectedChatId}
                  onOpenRun={onNavigateToChat}
                  activityLineOf={activityLineOf}
                />
              ))}
              {/* An incomplete request list leaves every run looking idle and the tab unbadged,
                  which is a confident all-clear from the one surface whose job is to say an agent
                  is stuck. Say so instead, as the Activity pane and its bell do. */}
              {pendingStatus !== "ready" && (
                <p className="m-0 px-1 py-3 text-center text-[12px] leading-4 text-kumo-inactive">
                  {pendingStatus === "error" ? PENDING_ERROR_COPY : PENDING_CHECKING_COPY}
                </p>
              )}
            </div>
          )
        ) : chatList.length === 0 ? (
          <p className="text-sm text-kumo-inactive text-center py-8">
            No conversations yet
          </p>
        ) : (
          <div className="flex flex-col gap-1">
            {visibleChatList.length === 0 ? (
              // Every chat in the workspace was started by an agent, so the Chats tab is empty
              // while the Agents tab has all of them.
              <div className="py-8 text-center">
                <p className="text-[13px] leading-[18px] text-kumo-inactive">
                  No conversations of your own yet
                </p>
                <button
                  type="button"
                  onClick={() => setListTab("agents")}
                  className="mt-2 cursor-pointer rounded-md px-2 py-1 text-[12px] leading-4 font-medium text-kumo-subtle transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none"
                >
                  See agents
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                {bucketedVisibleChats.map(({ bucket, items }) => (
                  <section key={bucket} className="flex flex-col gap-0.5">
                    <p className="mb-1 px-1 text-[11px] font-medium uppercase tracking-[0.08em] text-kumo-inactive">
                      {CHAT_TIME_BUCKET_LABELS[bucket]}
                    </p>
                    {items.map((chat) => (
              <div key={chat.id} className="relative">
                {(() => {
                  const isRenaming = renamingChatId === chat.id;
                  const readState = unread?.chats?.find(item =>
                    item.workspaceId === workspaceId && item.chatId === chat.id);
                  const unreadMessageCount = unreadCountOf(unread, workspaceId, chat.id);
                  const notificationsEnabled = readState?.notificationsEnabled ?? !chat.notificationsRequireParticipation;
                  return (
                  <div
                    onClick={isRenaming ? undefined : () => onNavigateToChat(chat.id)}
                    className={`group flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-[background-color] duration-150 ease-out ${
                      isRenaming
                        ? "cursor-default bg-kumo-base ring-1 ring-kumo-ring/40"
                        : sidebarMode && chat.id === selectedChatId
                          ? "cursor-pointer bg-kumo-recessed"
                          : "cursor-pointer hover:bg-kumo-tint"
                    }`}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex min-w-0 items-center gap-2">
                        {isRenaming ? (
                          <input
                            type="text"
                            value={renamingInput}
                            onChange={(e) => setRenamingInput(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleSaveListRename(chat.id);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                cancelListRename();
                              }
                            }}
                            onBlur={() => handleSaveListRename(chat.id)}
                            autoFocus
                            spellCheck={false}
                            autoCapitalize="off"
                            autoCorrect="off"
                            aria-label={`Rename ${chat.title}`}
                            className="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default outline-none placeholder:text-kumo-inactive"
                          />
                        ) : (
                          // The row's click handler serves pointer users; this button is the keyboard entry point.
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigateToChat(chat.id);
                            }}
                            aria-current={sidebarMode && chat.id === selectedChatId ? "true" : undefined}
                            className="-my-1 min-w-0 cursor-pointer truncate rounded-sm py-1 text-left text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-contrast"
                          >
                            {chat.title}
                          </button>
                        )}
                        {!isRenaming && chat.activeAgent ? (
                          <span className="inline-flex flex-shrink-0 cursor-pointer items-center gap-1 text-[11px] leading-4 font-medium text-kumo-brand">
                            <span className="h-1.5 w-1.5 rounded-full bg-kumo-brand animate-pulse" />
                            Working
                          </span>
                        ) : !isRenaming && chatHasProposedChanges(chat) ? (
                          <Tooltip content="This conversation has pending changes" asChild>
                            <span className="inline-flex flex-shrink-0 cursor-pointer items-center gap-1 text-[11px] leading-4 font-medium text-kumo-warning">
                              <span className="h-1.5 w-1.5 rounded-full bg-kumo-warning" />
                              Pending changes
                            </span>
                          </Tooltip>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-kumo-inactive">
                        {(() => {
                          // While an agent works, its current step replaces the row's metadata:
                          // that is the thing worth knowing about a chat you are not looking at,
                          // and the time and cost are still moving anyway.
                          const activity = chat.activeAgent ? activityLineOf(chat.id) : undefined;
                          if (activity) {
                            return <span className="min-w-0 truncate">{activity}</span>;
                          }
                          return (
                            <>
                              <span className="flex-shrink-0">
                                {formatChatRowTime(chat.lastActive, bucket, chatListNow)}
                              </span>
                              {chat.totalCost != null && (
                                <>
                                  <span className="flex-shrink-0" aria-hidden="true">·</span>
                                  <span className="flex-shrink-0 font-mono">
                                    ${chat.totalCost.toFixed(4)}
                                  </span>
                                </>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </div>
                    {!isRenaming && notificationsEnabled && (
                      <UnreadBadge count={unreadMessageCount} />
                    )}
                    {!isRenaming && (
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          render={
                            <WorkshopIconButton
                              aria-label={`Actions for ${chat.title}`}
                              onClick={(e) => e.stopPropagation()}
                              className="!h-9 !w-9 flex-shrink-0 text-kumo-inactive opacity-100 focus:opacity-100 group-hover:opacity-100 data-[popup-open]:opacity-100 sm:!h-7 sm:!w-7 sm:opacity-0"
                            >
                              <DotsThreeVertical size={14} />
                            </WorkshopIconButton>
                          }
                        />
                        <DropdownMenu.Content
                          onClick={(event) => event.stopPropagation()}
                          className="themed-floating-shadow !z-[1100] !min-w-[144px] rounded-lg border border-kumo-line bg-kumo-base p-1"
                        >
                          <DropdownMenu.Item disabled={!unread?.chats || unreadMessageCount === 0} onClick={() => {
                            void unread?.markRead(overseer, chat.id).catch(() => {});
                          }}>Mark thread read</DropdownMenu.Item>
                          <DropdownMenu.Item disabled={!unread?.chats || unreadMessageCount > 0} onClick={() => {
                            void unread?.markUnread(overseer, chat.id).catch(() => {});
                          }}>Mark thread unread</DropdownMenu.Item>
                          <ChatNotificationsMenu overseer={overseer} chatId={chat.id}
                            enabled={notificationsEnabled} override={readState?.notificationsEnabledOverride}
                            disabled={!unread?.chats} />
                          <DropdownMenu.Item
                            icon={<Pencil className="size-3" />}
                            onClick={() => startListRename(chat.id, chat.title)}
                            className="!h-auto rounded-md !px-2.5 !py-1.5 text-[12px] leading-4 tracking-[-0.2px] text-kumo-default transition-colors data-highlighted:bg-kumo-tint"
                          >
                            Rename
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            icon={<Trash className="size-3" />}
                            variant="danger"
                            onClick={() => handleDeleteChat(chat.id, chat.title)}
                            className="!h-auto rounded-md !px-2.5 !py-1.5 text-[12px] leading-4 tracking-[-0.2px] transition-colors data-highlighted:bg-kumo-danger-tint"
                          >
                            Delete
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu>
                    )}
                  </div>
                  );
                })()}
              </div>
                    ))}
                  </section>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* New chat input — pinned to bottom. ChatComposer supplies its own
          horizontal padding, so the wrapper just adds the top divider; no
          extra p-4 (which would shrink the input vs. the in-chat composer). */}
      <div className="flex-shrink-0 border-t border-kumo-line">
        <div className={useConstrainedChatWidth ? "mx-auto w-full max-w-[920px]" : ""}>
          {/* Attachments and pending resource operations belong to this workspace's composer. */}
          <ChatComposer
            key={workspaceId}
            overseer={overseer}
            ownsWorkspace={ownsWorkspace}
            createCapsuleGatekeeper={(accountId, url) =>
              newCapsuleGatekeeper(overseer, accountId, url)
            }
            getOverseer={getOverseer}
            deferToReplacementSession
            onSend={handleNewChatSend}
            focusOffer={focusForChat(unusedPaneFocus, null)}
            onFocusOfferUsed={onFocusOfferUsed}
            latestFocusOffer={latestFocusOffer}
            isAgentActive={false}
            models={availableModels}
            selectedModel={selectedModel === null ? null : { id: selectedModel }}
            modelsLoading={modelsLoading}
            onModelChange={handleModelChange}
            mode={{
              mode: startMode,
              restricted: restricted === true,
              onModeChange: setNewChatModeChoice,
            }}
            showThinkingTraces={showThinkingTraces}
            onToggleThinkingTraces={toggleShowThinkingTraces}
            minRows={2}
            newChat
            draftUpdateBanner={stagingBar ? <>{workspaceTray}{stagingBar}</> : workspaceTray}
            draftStorageKey={currentUser && workspaceId
              ? composerDraftStorageKey(currentUser.id, `workspace:${workspaceId}:new`)
              : undefined}
          />
          {/* Reserve the same height as the token/cost row to avoid layout shift. */}
          <div aria-hidden className="min-h-[1rem]" />
        </div>
      </div>
    </div>
  );

  // ─── main render ─────────────────────────────────────────────────────────────
  return (
    <div
      className={`flex h-full bg-kumo-base ${sidebarMode ? "flex-row" : "flex-col"}`}
    >
      {/* ── Sidebar mode: conversations list on the left ───────────────────── */}
      {sidebarMode && (
        <>
          <div
            className="flex flex-col border-r border-kumo-line flex-shrink-0"
            style={{ width: sidebarWidth }}
          >
            {chatListPanel}
          </div>
          {/* Resize handle */}
          <div
            className="w-1 flex-shrink-0 bg-kumo-line hover:bg-kumo-brand cursor-col-resize transition-colors relative touch-none"
            onPointerDown={handleSidebarPointerDown}
            onPointerMove={handleSidebarPointerMove}
            onPointerUp={handleSidebarPointerUp}
            onPointerCancel={handleSidebarPointerUp}
          >
            {/* Widened only to the right: the chat list's scrollbar sits just left of the handle. */}
            <div className="absolute inset-y-0 left-0 -right-2" />
          </div>
        </>
      )}

      {/* ── Detail pane: an agent's runs, a chat, or (outside sidebar mode) the list ──── */}
      {selectedAgent ? (
        <AgentRunsPane
          agent={selectedAgent}
          now={chatListNow}
          workspaceId={workspaceId}
          overseer={overseer}
          pendingForRun={pendingForRun}
          restricted={restricted === true}
          selectedChatId={selectedChatId}
          onOpenRun={(chatId) => {
            setAgentScreen(null);
            onNavigateToChat(chatId);
          }}
          // In sidebar mode the agent list is still on screen, so the pane needs no way back.
          onBack={sidebarMode ? undefined : () => setAgentScreen(null)}
          activityLineOf={activityLineOf}
        />
      ) : !sidebarMode && selectedChatId === null ? (
        chatListPanel
      ) : selectedChatId !== null ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Tab bar — in sidebar mode, show Chat / Connections tabs */}
          {sidebarMode && (
            <div className="flex h-12 flex-shrink-0 items-center gap-5 border-b border-kumo-line px-4">
              <button
                type="button"
                onClick={() => setSidebarActiveTab("chat")}
                className={`relative flex h-full cursor-pointer items-center text-[13px] leading-[18px] tracking-[-0.25px] transition-colors ${
                  sidebarActiveTab === "chat"
                    ? "font-medium text-kumo-default after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-kumo-contrast/70"
                    : "font-normal text-kumo-subtle hover:text-kumo-default"
                }`}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => setSidebarActiveTab("connections")}
                className={`relative flex h-full cursor-pointer items-center text-[13px] leading-[18px] tracking-[-0.25px] transition-colors ${
                  sidebarActiveTab === "connections"
                    ? "font-medium text-kumo-default after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-kumo-contrast/70"
                    : "font-normal text-kumo-subtle hover:text-kumo-default"
                }`}
              >
                Connections
              </button>
            </div>
          )}

          {/* Connections tab content */}
          {sidebarMode &&
            sidebarActiveTab === "connections" &&
            renderExtraTab && (
              <div className="flex-1 overflow-auto">{renderExtraTab()}</div>
            )}

          {/* Chat content — hidden when connections tab is active in sidebar mode */}
          {(!sidebarMode || sidebarActiveTab === "chat") && (
            <>
              {/* Chat sub-header — hidden in sidebar mode (list is always visible) */}
              {!sidebarMode && (
                <div className="flex h-12 flex-shrink-0 items-center justify-between gap-2 border-b border-kumo-line px-4">
                  <WorkshopIconButton
                    onClick={() => onNavigateToChat(null)}
                    className="!h-8 !w-8 flex-shrink-0"
                    title={backLabel}
                    aria-label={backLabel}
                  >
                    <CaretLeft size={14} />
                  </WorkshopIconButton>

                  {isEditingTitle ? (
                    <div className="flex items-center gap-1 flex-1 min-w-0">
                      <WorkshopInput
                        type="text"
                        value={titleInput}
                        onChange={(e) => setTitleInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return;
                          if (e.key === "Enter") handleSaveChatTitle();
                          if (e.key === "Escape") handleCancelTitleEdit();
                        }}
                        autoFocus
                        className="!h-8 min-w-0 flex-1 bg-kumo-tint text-[13px] font-medium"
                      />
                      <WorkshopIconButton
                        onClick={handleSaveChatTitle}
                        disabled={!titleInput.trim()}
                        className="!h-8 !w-8 hover:text-kumo-brand disabled:opacity-30"
                        aria-label="Save chat title"
                      >
                        <Check size={13} />
                      </WorkshopIconButton>
                      <WorkshopIconButton
                        onClick={handleCancelTitleEdit}
                        className="!h-8 !w-8"
                        aria-label="Cancel title edit"
                      >
                        <X size={13} />
                      </WorkshopIconButton>
                    </div>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default">
                        {currentChatMetadata?.title || "Chat"}
                      </span>
                      <WorkshopIconButton
                        onClick={() => setIsEditingTitle(true)}
                        className="!h-8 !w-8 flex-shrink-0 text-kumo-inactive hover:text-kumo-subtle"
                        title="Rename chat"
                        aria-label="Rename chat"
                      >
                        <Pencil size={11} />
                      </WorkshopIconButton>
                    </>
                  )}

                  <WorkshopIconButton
                    onClick={() => handleDeleteChat()}
                    danger
                    className="!h-8 !w-8 flex-shrink-0 text-kumo-inactive"
                    title="Delete chat"
                    aria-label="Delete chat"
                  >
                    <Trash size={14} />
                  </WorkshopIconButton>
                </div>
              )}

              {/* Messages */}
              <div
                ref={messagesContainerRef}
                onScroll={handleMessagesScroll}
                className="chat-panel min-h-0 flex-1 overscroll-contain overflow-y-auto"
              >
                {isLoading ? (
                  <div className="flex items-center justify-center py-10">
                    <div className="w-5 h-5 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
                  </div>
                ) : (
                  <ReadTimeline
                    key={`${workspaceId}:${selectedChatId}`}
                    workspaceId={workspaceId}
                    overseer={overseer}
                    chatId={selectedChatId}
                    container={messagesContainerRef}
                    oldestSequence={oldestLoadedSequence}
                    latestSequence={currentMessages.at(-1)?.sequence ?? -1}
                    loadingEarlier={isLoadingEarlier}
                    loadEarlier={handleShowEarlierMessages}
                    onUnreadNavigation={handleUnreadNavigation}
                    className={`flex flex-col px-3 pt-5 sm:px-6 sm:pt-8 ${pendingConsoleLogCount > 0 ? "pb-16" : "pb-8"} ${useConstrainedChatWidth ? "mx-auto w-full max-w-[920px]" : ""}`}
                  >
                    {isLoadingEarlier && (
                      <div className="mx-auto mb-6 text-[12px] leading-4 font-medium text-kumo-inactive">
                        Loading earlier messages…
                      </div>
                    )}

                    {displayEntries.map((entry, entryIndex) => {
                      const entryTopClass = entryTopClasses[entryIndex] ?? "";
                      if (entry.type === "compactionCut") {
                        // Only meaningful alongside the summary it belongs to, which is announced
                        // further down; on its own it would be a line with nothing to explain it.
                        if (!expandedCompactions.has(entry.boundary.to)) return null;
                        return (
                          <div key={entry.key} className={`${entryTopClass} mb-4 max-w-[860px]`}>
                            <div className="flex items-center gap-3" role="separator">
                              <span className="h-px flex-1 bg-kumo-line/60" aria-hidden="true" />
                              <span className="flex-shrink-0 text-[11px] leading-4 font-medium tracking-[0.6px] text-kumo-inactive uppercase">
                                Kept in full from here
                              </span>
                              <span className="h-px flex-1 bg-kumo-line/60" aria-hidden="true" />
                            </div>
                          </div>
                        );
                      }

                      if (entry.type === "compactionBoundary") {
                        const expanded = expandedCompactions.has(entry.boundary.to);
                        const kept = entry.keptRows;
                        const summary = (
                          <div className="themed-surface-inset mt-3 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3.5">
                            {kept !== undefined && (
                              // Says what the agent traded away and what it still has, since the
                              // marker sits at the request rather than at the cut it describes.
                              <p className="mb-3 text-[12px] leading-[17px] text-kumo-subtle">
                                The agent reads this in place of everything earlier in the chat.{" "}
                                {kept === 0
                                  ? "Nothing after it was kept."
                                  : `The ${kept === 1 ? "message" : `${kept} messages`} after the cut ${kept === 1 ? "was" : "were"} kept in full.`}
                              </p>
                            )}
                            <div className={`min-w-0 text-[13px] leading-[19px] ${styles.markdownContent}`}>
                              <MarkdownMessage message={entry.boundary.summary} />
                            </div>
                          </div>
                        );

                        // Announced at the user's request: an event where they asked, not a rule
                        // across the thread. The rule belongs at the cut, and appears there when
                        // this is opened.
                        if (entry.requestedBy) {
                          return (
                            <div key={entry.key} className={`${entryTopClass} max-w-[860px] py-1`}>
                              <button
                                type="button"
                                onClick={() => toggleCompactionSummary(entry.boundary.to)}
                                aria-expanded={expanded}
                                className="inline-flex cursor-pointer items-center gap-3 rounded-md px-1.5 text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none"
                              >
                                <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                                  <Brain size={16} />
                                </span>
                                <span className="font-medium">
                                  {entry.requestedBy.name} compacted the context
                                </span>
                                <CaretRight
                                  size={11}
                                  weight="bold"
                                  className={`transition-transform duration-150 ease-out ${expanded ? "rotate-90" : ""}`}
                                />
                              </button>
                              {expanded && summary}
                            </div>
                          );
                        }

                        return (
                          <div key={entry.key} className={`${entryTopClass} mb-4 max-w-[860px]`}>
                            <div className="flex items-center gap-3" role="separator" aria-label="Context compacted">
                              <span className="h-px flex-1 bg-kumo-line" aria-hidden="true" />
                              <button
                                type="button"
                                onClick={() => toggleCompactionSummary(entry.boundary.to)}
                                aria-expanded={expanded}
                                className="flex flex-shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-[11px] leading-4 font-medium tracking-[0.6px] text-kumo-inactive uppercase transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none"
                              >
                                <Brain size={13} aria-hidden="true" />
                                Context compacted
                                <CaretRight
                                  size={11}
                                  weight="bold"
                                  className={`transition-transform duration-150 ease-out ${expanded ? "rotate-90" : ""}`}
                                />
                              </button>
                              <span className="h-px flex-1 bg-kumo-line" aria-hidden="true" />
                            </div>
                            {expanded && summary}
                          </div>
                        );
                      }

                      if (entry.type === "modelChange") {
                        return (
                          <div key={entry.key} className={`${entryTopClass} max-w-[860px] py-1 text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle`}>
                            <div className="flex items-center gap-3 px-1.5 py-1">
                              <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                                <Swap size={16} />
                              </span>
                              <span className="min-w-0 truncate">
                                Switched to {entry.author.name}
                              </span>
                            </div>
                          </div>
                        );
                      }

                      if (entry.type === "savedChanges") {
                        const isOwnChange = entry.message.author.id === currentUser?.id;
                        const actor = isOwnChange ? "You" : entry.message.author.name;
                        // A user-authored creation is recorded as a "changes" message carrying
                        // createdGadgets over a no-op update, so label it as a creation rather
                        // than as saved edits.
                        const createdGadgets = entry.message.createdGadgets ?? [];
                        // An update-from-mainline batch merged other chats' accepted work into
                        // this draft (see Overseer.updateChatFromMainline()); label it as such,
                        // including how many files still carry conflict markers.
                        const mainlineMerge = entry.message.mainlineMerge;
                        const conflictCount = mainlineMerge?.conflictPaths.length ?? 0;
                        const label = mainlineMerge
                          ? `${actor} brought the gadget's latest changes into this draft${
                              conflictCount > 0
                                ? ` — ${conflictCount} ${conflictCount === 1 ? "file has" : "files have"} conflicts marked in the code`
                                : ""}`
                          : createdGadgets.length > 0
                          ? `${actor} created ${createdGadgets.length === 1 ? "gadget" : "gadgets"} ${
                              createdGadgets.map((g) => `“${g.title}”`).join(", ")}`
                          : `${actor} saved edits`;
                        // A mainline merge recorded before merges were commits can't be
                        // reverted while still proposed: it advanced the chat's pins with no
                        // record of where they were, and erasing it would let a later accept
                        // silently overwrite the mainline content it brought in (the server
                        // refuses too). One that records its `gadgets` puts the pins back.
                        const irrevocableMerge =
                          mainlineMerge !== undefined && mainlineMerge.gadgets === undefined;
                        const discardLabel = irrevocableMerge
                          ? "This update can't be discarded: it brought in changes already accepted elsewhere. Edit the files instead."
                          : mainlineMerge
                          ? entry.message.sequence === lastDurablePendingChange?.sequence
                            ? "Discard this update"
                            : "Discard this update and later changes"
                          : getSavedEditsDiscardLabel(
                              entry.message.sequence === lastDurablePendingChange?.sequence,
                              createdWorkpiecesOf(entry.message),
                            );
                        return (
                          <div key={entry.key} className={`${entryTopClass} group/savedChanges max-w-[860px] py-1 text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle`}>
                            <div className="flex items-center gap-3 px-1.5 py-1">
                              <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                                <PencilSimple size={15} />
                              </span>
                              <span className="min-w-0 truncate font-medium">
                                {label}
                              </span>
                              <div className="flex flex-shrink-0 items-center gap-1 opacity-100 transition-opacity duration-150 ease-out sm:opacity-0 sm:group-hover/savedChanges:opacity-100 sm:group-focus-within/savedChanges:opacity-100">
                                {/* Edits from before the current epoch (i.e. before the chat's
                                    conversion to git-backed storage) can't be discarded
                                    individually -- only the banner's discard-all covers them. */}
                                {entry.message.sequence >= chatEpoch && (
                                <Tooltip content={discardLabel} asChild>
                                  <button
                                    type="button"
                                    disabled={isAgentActive || irrevocableMerge}
                                    onClick={() => handleRevertChanges(entry.message.sequence)}
                                    className="flex cursor-pointer items-center rounded-md p-1 text-kumo-inactive transition-[color,opacity,transform] duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-40"
                                    aria-label={discardLabel}
                                  >
                                    <ArrowUUpLeft size={15} />
                                  </button>
                                </Tooltip>
                                )}
                                <Tooltip content={formatFullTimestamp(entry.message.timestamp)} asChild>
                                  <span className="px-1 font-mono text-[11px] leading-4 text-kumo-inactive">
                                    {entry.message.timestamp.toLocaleTimeString([], {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                </Tooltip>
                              </div>
                            </div>
                          </div>
                        );
                      }

                      if (entry.type === "blueprintProposal") {
                        return (
                          <div key={entry.key} className={`${entryTopClass} max-w-[860px] space-y-2`}>
                            {entry.merges.map((merge) => (
                              <BlueprintProposalNotice
                                key={merge.gadgetId}
                                merge={merge}
                                status={entry.status}
                                reviewed={entry.agentFollowed || isAgentActive}
                              />
                            ))}
                          </div>
                        );
                      }

                      if (entry.type === "turnRollup") {
                        const pendingChange =
                          pendingChangeByTurnItemSeq.get(entry.lastMessageSequence) ?? null;
                        const rollupCreated: CreatedWorkpieceCardInfo[] = [];
                        const seenCreated = new Set<number>();
                        for (const inner of entry.entries) {
                          const seq = entryLastSequence(inner);
                          for (const created of createdWorkpiecesByTurnItemSeq.get(seq) ?? []) {
                            if (seenCreated.has(created.workpieceId)) continue;
                            seenCreated.add(created.workpieceId);
                            rollupCreated.push(created);
                          }
                        }
                        const footer = pendingChange ? (
                          <WorkUndoFooter
                            changeSequence={pendingChange.revertFrom}
                            timestamp={entry.lastMessageTimestamp}
                            isTrailing={pendingChange.through === lastDurablePendingChange?.sequence}
                            createdWorkpieces={pendingChange.createdWorkpieces}
                            disabled={isAgentActive}
                            onRevert={handleRevertChanges}
                          />
                        ) : undefined;

                        return (
                          <div key={entry.key} className={`${entryTopClass} min-w-0 w-full max-w-[860px] space-y-2`}>
                            <TurnRollupRow
                              title={entry.summary.title}
                              totalWorkCount={entry.summary.workCount}
                              failedCount={entry.summary.failedCount}
                              open={expandedToolCalls.has(entry.key)}
                              onToggle={() => toggleToolCallExpansion(entry.key)}
                              footer={footer}
                              {...activityTitlePropsFor(
                                {
                                  kind: "rollup",
                                  firstSequence: entry.firstSequence,
                                  lastSequence: entry.lastWorkSequence,
                                },
                                !entry.isLivePrefix,
                              )}
                            >
                              {entry.entries.map((inner) => {
                                if (inner.type === "workRun") {
                                  const thoughtKey = inner.leadingThought?.key ?? null;
                                  return (
                                    <div key={inner.key} className="space-y-1">
                                      {showThinkingTraces && inner.leadingThought && thoughtKey && (
                                        <ThinkingDisclosure
                                          reasoning={inner.leadingThought.reasoning}
                                          open={expandedToolCalls.has(thoughtKey)}
                                          onToggle={() => toggleToolCallExpansion(thoughtKey)}
                                          renderMarkdown={renderActivityMarkdown}
                                          compact
                                        />
                                      )}
                                      {inner.workSummary && (
                                        <WorkPhaseRow
                                          items={inner.workItems}
                                          summary={inner.workSummary}
                                          open={expandedToolCalls.has(inner.workSummary.phaseKey)}
                                          expandedKeys={expandedToolCalls}
                                          onToggle={toggleToolCallExpansion}
                                          showThinkingTraces={showThinkingTraces}
                                          outputOf={resolveToolOutput}
                                          iconOfCall={renderActivityCallIcon}
                                          renderToolDetails={renderActivityToolDetails}
                                          renderObservationDetails={renderActivityObservationDetails}
                                          renderMarkdown={renderActivityMarkdown}
                                          {...activityTitlePropsFor(
                                            {
                                              kind: "phase",
                                              firstSequence: inner.firstSequence,
                                              lastSequence: inner.lastWorkSequence,
                                            },
                                            inner.workSummary.workCount >= 2,
                                          )}
                                        />
                                      )}
                                    </div>
                                  );
                                }

                                const innerMsg = inner.message;
                                if (innerMsg.type !== "message") return null;
                                const innerThoughtKey = `thought-${inner.key}`;
                                const innerHasText = innerMsg.message.trim().length > 0;
                                return (
                                  <div key={inner.key} className="space-y-1.5">
                                    {showThinkingTraces && !!innerMsg.reasoning?.trim() && (
                                      <ThinkingDisclosure
                                        reasoning={innerMsg.reasoning}
                                        open={expandedToolCalls.has(innerThoughtKey)}
                                        onToggle={() => toggleToolCallExpansion(innerThoughtKey)}
                                        renderMarkdown={renderActivityMarkdown}
                                        compact
                                      />
                                    )}
                                    {innerHasText && (
                                      <div className={`pl-1.5 text-[13.5px] leading-[21px] tracking-[-0.2px] text-kumo-subtle ${styles.markdownContent}`}>
                                        <MarkdownMessage
                                          message={innerMsg.message}
                                          capsules={innerMsg.capsules}
                                          formats={innerMsg.formats}
                                        />
                                      </div>
                                    )}
                                    {inner.workSummary && inner.workItems ? (
                                      <WorkPhaseRow
                                        items={inner.workItems}
                                        summary={inner.workSummary}
                                        open={expandedToolCalls.has(inner.workSummary.phaseKey)}
                                        expandedKeys={expandedToolCalls}
                                        onToggle={toggleToolCallExpansion}
                                        showThinkingTraces={showThinkingTraces}
                                        outputOf={resolveToolOutput}
                                        iconOfCall={renderActivityCallIcon}
                                        renderToolDetails={renderActivityToolDetails}
                                        renderObservationDetails={renderActivityObservationDetails}
                                        renderMarkdown={renderActivityMarkdown}
                                        {...activityTitlePropsFor(
                                          {
                                            kind: "phase",
                                            firstSequence: innerMsg.sequence,
                                            lastSequence: inner.lastWorkSequence ?? innerMsg.sequence,
                                          },
                                          inner.workSummary.workCount >= 2,
                                        )}
                                      />
                                    ) : showThinkingTraces && inner.workItems?.map((item) =>
                                      item.kind === "thought" ? (
                                        <ThinkingDisclosure
                                          key={item.key}
                                          reasoning={item.reasoning}
                                          open={expandedToolCalls.has(item.key)}
                                          onToggle={() => toggleToolCallExpansion(item.key)}
                                          renderMarkdown={renderActivityMarkdown}
                                          compact
                                        />
                                      ) : null,
                                    )}
                                  </div>
                                );
                              })}
                            </TurnRollupRow>
                            {rollupCreated.map((created) => (
                              <CreatedWorkpieceChatCard
                                key={created.workpieceId}
                                created={created}
                                onOpen={() => onOpenGadget(created.workpieceId)}
                              />
                            ))}
                          </div>
                        );
                      }

                      if (entry.type === "workRun") {
                        const pendingChange =
                          pendingChangeByTurnItemSeq.get(entry.lastMessageSequence) ?? null;
                        const createdWorkpieces =
                          createdWorkpiecesByTurnItemSeq.get(entry.lastMessageSequence) ?? [];
                        const isMergedLiveWorkRun =
                          isAgentActive &&
                          provisionalToolCalls.length > 0 &&
                          entryIndex === displayEntries.length - 1;
                        const mergedLiveCalls: readonly ProvisionalToolCallLike[] | undefined =
                          isMergedLiveWorkRun ? provisionalToolCalls : undefined;
                        const leadingThoughtKey = entry.leadingThought?.key ?? null;
                        const effectiveSummary = entry.workSummary ?? (mergedLiveCalls
                          ? {
                              phaseKey: phaseKeyForProvisional(mergedLiveCalls),
                              title: describeProvisionalBatch(mergedLiveCalls),
                              workCount: 0,
                              failedCount: 0,
                              isSingle: false,
                            }
                          : null);
                        const footer = pendingChange ? (
                          <WorkUndoFooter
                            changeSequence={pendingChange.revertFrom}
                            timestamp={entry.lastMessageTimestamp}
                            isTrailing={pendingChange.through === lastDurablePendingChange?.sequence}
                            createdWorkpieces={pendingChange.createdWorkpieces}
                            disabled={isAgentActive}
                            standalone={!effectiveSummary}
                            onRevert={handleRevertChanges}
                          />
                        ) : undefined;
                        const fallbackThoughts = !effectiveSummary && showThinkingTraces
                          ? entry.workItems.filter(
                              (item): item is Extract<WorkActivityItem, { kind: "thought" }> =>
                                item.kind === "thought",
                            )
                          : [];
                        return (
                          <div key={entry.key} className={`${entryTopClass} min-w-0 w-full max-w-[860px] space-y-1.5`}>
                            {showThinkingTraces && entry.leadingThought && leadingThoughtKey && (
                              <ThinkingDisclosure
                                reasoning={entry.leadingThought.reasoning}
                                open={expandedToolCalls.has(leadingThoughtKey)}
                                onToggle={() => toggleToolCallExpansion(leadingThoughtKey)}
                                renderMarkdown={renderActivityMarkdown}
                              />
                            )}
                            {effectiveSummary ? (
                              <WorkPhaseRow
                                items={entry.workItems}
                                provisionalCalls={mergedLiveCalls}
                                summary={effectiveSummary}
                                open={expandedToolCalls.has(effectiveSummary.phaseKey)}
                                expandedKeys={expandedToolCalls}
                                onToggle={toggleToolCallExpansion}
                                showThinkingTraces={showThinkingTraces}
                                outputOf={resolveToolOutput}
                                iconOfCall={renderActivityCallIcon}
                                renderToolDetails={renderActivityToolDetails}
                                renderObservationDetails={renderActivityObservationDetails}
                                renderMarkdown={renderActivityMarkdown}
                                footer={footer}
                                {...(isMergedLiveWorkRun
                                  ? { modelTitle: liveActivityTitle }
                                  : activityTitlePropsFor(
                                      {
                                        kind: "phase",
                                        firstSequence: entry.firstSequence,
                                        lastSequence: entry.lastWorkSequence,
                                      },
                                      effectiveSummary.workCount >= 2,
                                    ))}
                              />
                            ) : (
                              <>
                                {fallbackThoughts.map((thought) => (
                                  <ThinkingDisclosure
                                    key={thought.key}
                                    reasoning={thought.reasoning}
                                    open={expandedToolCalls.has(thought.key)}
                                    onToggle={() => toggleToolCallExpansion(thought.key)}
                                    renderMarkdown={renderActivityMarkdown}
                                  />
                                ))}
                                {footer}
                              </>
                            )}
                            {createdWorkpieces.map((created) => (
                              <CreatedWorkpieceChatCard
                                key={created.workpieceId}
                                created={created}
                                onOpen={() => onOpenGadget(created.workpieceId)}
                              />
                            ))}
                          </div>
                        );
                      }

                      const msg = entry.message;
                      const endsUserGroup = !continuesUserGroup(entry, displayEntries[entryIndex + 1]);

                      return (
                        <div key={entry.key} className={entryTopClass}>
                        {/* ── user / AI text message ── */}
                        {msg.type === "slashCommand" && (
                          <div className="group/message relative flex flex-col items-end">
                            <div className="themed-user-bubble-shadow w-fit max-w-[min(680px,78%)] rounded-[24px] rounded-br-lg border border-transparent bg-kumo-bubble-user px-4 py-2.5 text-[14px] leading-[22px] tracking-[-0.25px] text-kumo-default">
                              <span className="whitespace-pre-wrap">
                                <SlashCommandMention
                                  name={msg.skillName}
                                  args={msg.request.args}
                                  id={msg.request.id}
                                  commandPosition={msg.request.commandPosition}
                                  getOverseer={getOverseer}
                                />
                              </span>
                            </div>
                            {endsUserGroup && (
                              <div className="mt-0.5 flex items-center justify-end gap-2 pr-1 text-[11px] leading-4 text-kumo-inactive opacity-100 transition-opacity duration-150 ease-out sm:opacity-0 sm:group-hover/message:opacity-100 sm:group-focus-within/message:opacity-100">
                                {!(hideOwnUserName && msg.author.id === currentUser?.id) && (
                                  <span className="font-medium">{msg.author.name}</span>
                                )}
                                <Tooltip content={formatFullTimestamp(msg.timestamp)} asChild>
                                  <span className="font-mono">
                                    {msg.timestamp.toLocaleTimeString([], {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                </Tooltip>
                              </div>
                            )}
                          </div>
                        )}
                        {msg.type === "message" && (
                          msg.author.type === "user" ? (
                            <div className="group/message relative flex flex-col items-end">
                              {msg.attachments && msg.attachments.length > 0 && (
                                <ChatAttachmentGrid
                                  attachments={msg.attachments}
                                  loadContent={(attachment, signal, limit) =>
                                    readChatAttachment(overseer, msg.chatId, attachment, signal, limit)}
                                />
                              )}
                              {/* A message that is only attachments has no bubble. */}
                              {(entry.slashCommand || msg.message.trim()) && (
                                <div className={userBubbleClassName}>
                                  {entry.slashCommand ? (
                                    // What the command expanded into is the agent's context, not
                                    // something to re-read here.
                                    <div className="whitespace-pre-wrap">
                                      <SlashCommandMention
                                        name={entry.slashCommand.skillName}
                                        args={entry.slashCommand.request.args}
                                        id={entry.slashCommand.request.id}
                                        commandPosition={entry.slashCommand.request.commandPosition}
                                        formats={msg.formats}
                                        getOverseer={getOverseer}
                                      />
                                    </div>
                                  ) : msg.message.trim() && (
                                    <MarkdownMessage
                                      message={msg.message}
                                      capsules={msg.capsules}
                                      formats={msg.formats}
                                      preserveLineBreaks
                                    />
                                  )}
                                </div>
                              )}
                              {msg.focus && (
                                <MessageFocusChip focus={msg.focus} onOpenFocus={onOpenFocus} />
                              )}
                              {endsUserGroup && (
                                <div className="mt-0.5 flex items-center justify-end gap-2 pr-1 text-[11px] leading-4 text-kumo-inactive opacity-100 transition-opacity duration-150 ease-out sm:opacity-0 sm:group-hover/message:opacity-100 sm:group-focus-within/message:opacity-100">
                                  {/* hideOwnUserName implies currentUser is non-null (see memo). */}
                                  {!(hideOwnUserName && msg.author.id === currentUser?.id) && (
                                    <span className="font-medium">{msg.author.name}</span>
                                  )}
                                  <Tooltip content={formatFullTimestamp(msg.timestamp)} asChild>
                                    <span className="font-mono">
                                      {msg.timestamp.toLocaleTimeString([], {
                                        hour: "2-digit",
                                        minute: "2-digit",
                                      })}
                                    </span>
                                  </Tooltip>
                                </div>
                              )}
                            </div>
                          ) : (() => {
                            const isMergedLiveMessage =
                              isAgentActive &&
                              provisionalToolCalls.length > 0 &&
                              entryIndex === displayEntries.length - 1 &&
                              canAttachLiveWorkToEntry(entry);
                            const mergedMessageLiveCalls: readonly ProvisionalToolCallLike[] | undefined =
                              isMergedLiveMessage ? provisionalToolCalls : undefined;
                            const messageWorkItems = entry.workItems ?? [];
                            const messageWorkSummary = entry.workSummary ?? (mergedMessageLiveCalls
                              ? {
                                  phaseKey: phaseKeyForProvisional(mergedMessageLiveCalls),
                                  title: describeProvisionalBatch(mergedMessageLiveCalls),
                                  workCount: 0,
                                  failedCount: 0,
                                  isSingle: false,
                                }
                              : null);
                            const hasMessageText = msg.message.trim().length > 0;
                            const reasoningText = msg.reasoning?.trim() ? msg.reasoning : null;
                            const showReasoning = showThinkingTraces && reasoningText !== null;
                            // Derive from entry.key (retained across streaming -> stored via
                            // answerKeysRef) so an open live thought stays open and keeps focus.
                            const thinkingKey = `thought-${entry.key}`;
                            const isLiveThinking =
                              entry.streaming === true &&
                              !hasMessageText &&
                              provisionalToolCalls.length === 0;
                            const actionMessageSeq = entry.lastMessageSequence ?? msg.sequence;
                            const pendingChange = pendingChangeByTurnItemSeq.get(
                              actionMessageSeq,
                            ) ?? null;
                            const createdWorkpieces =
                              createdWorkpiecesByTurnItemSeq.get(actionMessageSeq) ?? [];
                            const attachActionsToWork =
                              !hasMessageText &&
                              !!pendingChange &&
                              !!messageWorkSummary;
                            const showActions =
                              completedAgentTurnMessageSeqs.has(actionMessageSeq) &&
                              (hasMessageText || (!!pendingChange && !attachActionsToWork));
                            const keepActionsVisible =
                              actionMessageSeq === latestCompletedAgentTurnMessageSeq;
                            const workFooter = attachActionsToWork && pendingChange ? (
                              <WorkUndoFooter
                                changeSequence={pendingChange.revertFrom}
                                timestamp={msg.timestamp}
                                isTrailing={pendingChange.through === lastDurablePendingChange?.sequence}
                                createdWorkpieces={pendingChange.createdWorkpieces}
                                disabled={isAgentActive}
                                onRevert={handleRevertChanges}
                              />
                            ) : undefined;
                            return (
                          <div className="min-w-0 w-full max-w-[860px] space-y-2">
                            <div className="group/agentMessage relative space-y-1.5">
                              {showReasoning && reasoningText !== null && (
                                <ThinkingDisclosure
                                  reasoning={reasoningText}
                                  live={isLiveThinking}
                                  open={expandedToolCalls.has(thinkingKey)}
                                  onToggle={() => toggleToolCallExpansion(thinkingKey)}
                                  renderMarkdown={renderActivityMarkdown}
                                />
                              )}

                              {hasMessageText && (
                                <div className={`text-[14px] leading-[22px] tracking-[-0.25px] text-kumo-default ${styles.markdownContent}`}>
                                  {msg.author.type === "agent" ? (
                                    <AgentAnswer
                                      message={msg.message}
                                      blocks={{ onSendMessage: handleSend, sendBlockedReason, onHeightChange: keepAtBottom,
                                        scrollRoot: messagesContainerRef, files: msg.embeds ? {oids: msg.embeds, readBlob: readFileBlob} : undefined }}
                                      streaming={entry.streaming === true}
                                    />
                                  ) : (
                                    <MarkdownMessage
                                      message={msg.message}
                                      capsules={msg.capsules}
                                      formats={msg.formats}
                                    />
                                  )}
                                </div>
                              )}

                              {showActions && (
                                <div className={`mt-0.5 -ml-1 flex items-center gap-1 transition-opacity duration-150 ease-out ${
                                  keepActionsVisible
                                    ? "opacity-100"
                                    : "opacity-100 sm:opacity-0 sm:group-hover/agentMessage:opacity-100 sm:group-focus-within/agentMessage:opacity-100"
                                }`}>
                                  {hasMessageText && (
                                    <Tooltip content="Copy message" asChild>
                                      <button
                                        type="button"
                                        onClick={() => handleCopyMessage(msg.message)}
                                        className="flex cursor-pointer items-center rounded-md p-1 text-kumo-inactive transition-[color,transform] duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.96]"
                                        aria-label="Copy message"
                                      >
                                        <Copy size={15} />
                                      </button>
                                    </Tooltip>
                                  )}
                                  {pendingChange && (() => {
                                    const label = getDiscardLabel(
                                      pendingChange.through === lastDurablePendingChange?.sequence,
                                      pendingChange.createdWorkpieces,
                                    );
                                    return (
                                    <Tooltip content={label} asChild>
                                      <button
                                        type="button"
                                        disabled={isAgentActive}
                                        onClick={() => handleRevertChanges(pendingChange.revertFrom)}
                                        className="flex cursor-pointer items-center rounded-md p-1 text-kumo-inactive transition-[color,opacity,transform] duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-40"
                                        aria-label={label}
                                      >
                                        <ArrowUUpLeft size={15} />
                                      </button>
                                    </Tooltip>
                                    );
                                  })()}
                                  <Tooltip content={formatFullTimestamp(msg.timestamp)} asChild>
                                    <span className="px-1 font-mono text-[11px] leading-4 text-kumo-inactive">
                                      {msg.timestamp.toLocaleTimeString([], {
                                        hour: "2-digit",
                                        minute: "2-digit",
                                      })}
                                    </span>
                                  </Tooltip>
                                </div>
                              )}
                            </div>

                            {createdWorkpieces.map((created) => (
                              <CreatedWorkpieceChatCard
                                key={created.workpieceId}
                                created={created}
                                onOpen={() => onOpenGadget(created.workpieceId)}
                              />
                            ))}

                            {messageWorkSummary ? (
                              <WorkPhaseRow
                                items={messageWorkItems}
                                provisionalCalls={mergedMessageLiveCalls}
                                summary={messageWorkSummary}
                                open={expandedToolCalls.has(messageWorkSummary.phaseKey)}
                                expandedKeys={expandedToolCalls}
                                onToggle={toggleToolCallExpansion}
                                showThinkingTraces={showThinkingTraces}
                                outputOf={resolveToolOutput}
                                iconOfCall={renderActivityCallIcon}
                                renderToolDetails={renderActivityToolDetails}
                                renderObservationDetails={renderActivityObservationDetails}
                                renderMarkdown={renderActivityMarkdown}
                                footer={workFooter}
                                {...activityTitlePropsFor(
                                  {
                                    kind: "phase",
                                    firstSequence: msg.sequence,
                                    lastSequence: entry.lastWorkSequence ?? msg.sequence,
                                  },
                                  !entry.streaming &&
                                    !mergedMessageLiveCalls &&
                                    Number.isFinite(msg.sequence) &&
                                    messageWorkSummary.workCount >= 2,
                                )}
                              />
                            ) : showThinkingTraces && messageWorkItems.map((item) =>
                              item.kind === "thought" ? (
                                <ThinkingDisclosure
                                  key={item.key}
                                  reasoning={item.reasoning}
                                  open={expandedToolCalls.has(item.key)}
                                  onToggle={() => toggleToolCallExpansion(item.key)}
                                  renderMarkdown={renderActivityMarkdown}
                                />
                              ) : null,
                            )}
                          </div>
                            );
                          })()
                        )}

                        {(msg.type === "merge" || msg.type === "revert") &&
                          (() => {
                            const isMerge = msg.type === "merge";
                            const ts = isMerge
                              ? messageStates.mergeTimestamps.get(msg.sequence)
                              : messageStates.revertTimestamps.get(
                                  msg.sequence,
                                );
                            return (
                              <div className="max-w-[860px] py-1 text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
                                <Tooltip
                                  content={
                                    isMerge
                                      ? `Accepted draft changes${ts ? ` through ${formatFullTimestamp(ts)}` : ""}.`
                                      : `Returned to the gadget state before the prompt sent ${ts ? `at ${ts.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "earlier"}.`
                                  }
                                  asChild
                                >
                                  <span className="inline-flex items-center gap-3 px-1.5">
                                    <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                                      {isMerge ? <Check size={16} /> : <ArrowUUpLeft size={16} />}
                                    </span>
                                    <span className="font-medium">
                                      {msg.author.name}{" "}
                                      {isMerge
                                        ? "accepted changes"
                                        : "discarded changes"}
                                    </span>
                                  </span>
                                </Tooltip>
                              </div>
                            );
                          })()}

                        {msg.type === "action" && renderActionCard(msg)}

                        {msg.type === "connectionRequest" && (
                          <ConnectionRequestCard
                            request={msg}
                            processing={processingConnections.has(msg.requestId)}
                            warning={ownerOnlyConnectionWarning && isOwnerOnlyConnectionRequest(msg) ? ownerOnlyConnectionWarning : undefined}
                            onSetUp={() => handleAcceptConnection(msg)}
                            onDeny={() => handleDenyConnection(msg.requestId)}
                          />
                        )}

                        {msg.type === "webFetchRequest" && (
                          <WebFetchRequestCard
                            overseer={overseer}
                            request={msg}
                            pendingRequestIds={pendingWebFetchRequestIds}
                          />
                        )}


                        {msg.type === "error" &&
                          (() => {
                            const key = `${msg.chatId}-${msg.sequence}`;
                            const isLast =
                              msg.sequence === lastMessageSequence &&
                              !isAgentActive;
                            const expanded = expandedErrors.has(key);
                            return (
                              <div className="group/work max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
                                <div className="flex w-full items-center gap-2 px-1.5 py-1">
                                  {msg.code === "stopped" ? (
                                    <Tooltip content={formatFullTimestamp(msg.timestamp)} asChild>
                                      <span className="flex min-w-0 flex-1 items-center gap-2">
                                        <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                                          <StopCircle size={16} weight="fill" />
                                        </span>
                                        <span className="min-w-0 truncate">Stopped</span>
                                      </span>
                                    </Tooltip>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => toggleErrorExpansion(key)}
                                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-md text-left transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.995]"
                                      aria-expanded={expanded}
                                    >
                                      <Tooltip content={formatFullTimestamp(msg.timestamp)} asChild>
                                        <span className="flex min-w-0 flex-1 items-center gap-2">
                                          <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-danger" aria-hidden="true">
                                            <WarningCircle size={16} weight="fill" />
                                          </span>
                                          <span className="flex min-w-0 flex-1 items-center gap-1">
                                            <span className="min-w-0 truncate">
                                              <span className="font-medium text-kumo-danger">Error: </span>
                                              <span className="text-kumo-subtle">{msg.message}</span>
                                            </span>
                                            <CaretRight
                                              size={13}
                                              weight="bold"
                                              className={`flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out ${expanded ? "rotate-90" : ""}`}
                                            />
                                          </span>
                                        </span>
                                      </Tooltip>
                                    </button>
                                  )}
                                  {isLast && msg.code === "usage_limit" && (
                                    <Tooltip content="Add credits to continue." asChild>
                                      <button
                                        type="button"
                                        onClick={() => setUsageModalOpen(true)}
                                        className="flex flex-shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-[13px] leading-4 font-medium text-kumo-default transition-[color,opacity,transform] duration-150 ease-out hover:text-kumo-default-hover focus-visible:text-kumo-default-hover focus-visible:outline-none active:scale-[0.98]"
                                      >
                                        <Lightning size={12} weight="bold" />
                                        Continue
                                      </button>
                                    </Tooltip>
                                  )}
                                  {/* A retry can't run while the workspace's storage is full. */}
                                  {isLast && msg.code !== "usage_limit" && msg.code !== "storage_full" && (
                                    <Tooltip content={msg.code === "stopped" ? "Continue where the agent stopped." : "Retry the last action."} asChild>
                                      <button
                                        type="button"
                                        onClick={() => handleRetry()}
                                        disabled={selectedModel === null}
                                        className="flex flex-shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-[13px] leading-4 font-medium text-kumo-default transition-[color,opacity,transform] duration-150 ease-out hover:text-kumo-default-hover focus-visible:text-kumo-default-hover focus-visible:outline-none active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                                      >
                                        <ArrowsClockwise size={12} weight="bold" />
                                        {msg.code === "stopped" ? "Continue" : "Retry"}
                                      </button>
                                    </Tooltip>
                                  )}
                                </div>
                                {expanded && (
                                  <div className="ml-8 mt-1">
                                    <pre className="max-h-48 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
                                      {msg.message}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                        {msg.type === "agentCallback" && (
                          <div className="max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
                            <Tooltip content={`Call received at ${formatFullTimestamp(msg.timestamp)}`} asChild>
                              <div className="flex items-center gap-3 px-1.5 py-1">
                                <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                                  <Code size={16} />
                                </span>
                                <span className="min-w-0 truncate font-mono text-[13px]">
                                  {msg.methodName}()
                                </span>
                                {msg.bindingName !== undefined && (
                                  <span className="min-w-0 flex-shrink truncate font-mono text-[12px] leading-4 text-kumo-inactive">
                                    env.{msg.bindingName}
                                  </span>
                                )}
                              </div>
                            </Tooltip>
                            {msg.argsSummary && (
                              <div className="ml-8 mt-1">
                                <pre className="max-h-24 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
                                  {msg.argsSummary}
                                </pre>
                              </div>
                            )}
                          </div>
                        )}
                        </div>
                      );
                    }).map((content, entryIndex) => {
                      const range = timelineRanges[entryIndex];
                      return range ? <TimelineReadItem key={displayEntries[entryIndex].key} {...range}>
                        {content}
                      </TimelineReadItem> : content;
                    })}

                    {currentRowBuffer && currentHasUserDraftRows && (() => {
                      const lastEditedAt = currentRowBuffer.lastUserEditAt;
                      const lastEntry = displayEntries[displayEntries.length - 1] ?? null;
                      const draftTopClass = !lastEntry
                        ? ""
                        : isUserMessageEntry(lastEntry)
                          ? "mt-6"
                          : entryEndsInWorkRow(lastEntry)
                            ? "mt-2"
                            : "mt-4";
                      return (
                        <div className={`${draftTopClass} max-w-[860px] py-1 text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle`}>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1.5">
                            <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
                              <Pencil size={16} />
                            </span>
                            <Tooltip
                              content={`Your edits are still a live draft.${lastEditedAt !== null ? ` Last edited ${formatFullTimestamp(lastEditedAt)}` : ''}`}
                              asChild
                            >
                              <span className="font-medium text-kumo-subtle">
                                Draft changes pending
                              </span>
                            </Tooltip>
                            <div className="flex flex-wrap items-center gap-2 text-[13px] leading-4">
                              <Tooltip content="Throw away these draft edits." asChild>
                                <button
                                  type="button"
                                  disabled={isAgentActive}
                                  onClick={handleDiscardDraftChanges}
                                  className="cursor-pointer rounded-md px-1 py-0.5 font-medium text-kumo-inactive transition-colors duration-150 ease-out hover:text-kumo-danger focus-visible:text-kumo-danger focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  Discard
                                </button>
                              </Tooltip>
                              <Tooltip content="Save these edits as a draft version. They won't affect the gadget until you accept changes." asChild>
                                <button
                                  type="button"
                                  disabled={isAgentActive}
                                  onClick={handleFinalizeDraftChanges}
                                  className="cursor-pointer rounded-md px-1 py-0.5 font-medium text-kumo-default transition-[color,opacity,transform] duration-150 ease-out hover:text-kumo-default-hover focus-visible:text-kumo-default-hover focus-visible:outline-none active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  Save draft
                                </button>
                              </Tooltip>
                            </div>
                          </div>
                        </div>
                      );
                    })()}

                    {isAgentActive && activeAgent && (() => {
                      // Placeholder shown only while the agent is active but hasn't produced
                      // visible output yet; once real output appears, that speaks for itself.
                      const hasShownReasoning =
                        showThinkingTraces && !!currentProvisionalState?.reasoning;
                      // Only while awaiting the agent's first output this turn; otherwise it
                      // flashes again in the gap after the last message finalizes but before
                      // isAgentActive clears.
                      const lastMessage =
                        currentMessages.length > 0
                          ? currentMessages[currentMessages.length - 1]
                          : null;
                      const awaitingFirstResponse =
                        !lastMessage ||
                        lastMessage.author.type === "user" ||
                        lastMessage.author.type === "gadget";
                      const showThinking =
                        !isCompacting &&
                        awaitingFirstResponse &&
                        !currentProvisionalState?.text &&
                        !hasShownReasoning &&
                        provisionalToolCalls.length === 0;

                      // Match the spacing this response gets once finalized (see rhythmTopClass)
                      // so it doesn't shift when streaming completes. Under the streaming answer's
                      // row, tool calls sit as they will inside its stored row.
                      const lastEntry =
                        displayEntries.length > 0
                          ? displayEntries[displayEntries.length - 1]
                          : null;
                      const mergedIntoLastEntry =
                        provisionalToolCalls.length > 0 && canAttachLiveWorkToEntry(lastEntry ?? undefined);
                      const unmergedProvisionalToolCalls = mergedIntoLastEntry
                        ? []
                        : provisionalToolCalls;

                      // The streamed text and reasoning are the last transcript row (see
                      // StreamingAnswer), so all that is left here may be nothing.
                      if (!isCompacting && !showThinking && unmergedProvisionalToolCalls.length === 0) {
                        return null;
                      }

                      const provisionalTopClass = !lastEntry
                        ? ""
                        : lastEntry.type === "modelChange" ||
                            (lastEntry.type === "message" && lastEntry.streaming)
                          ? "mt-2"
                          : isUserMessageEntry(lastEntry)
                            ? "mt-5"
                            : "mt-4";

                      return (
                        <div className={`group/agent min-w-0 w-full max-w-[860px] space-y-2 ${provisionalTopClass}`}>
                          {isCompacting && (
                            <div className={`inline-flex px-1.5 py-1 text-[14px] leading-5 tracking-[-0.25px] ${styles.thinkingShimmer}`}>
                              Compacting…
                            </div>
                          )}

                          {showThinking && (
                            <div className={`inline-flex px-1.5 py-1 text-[14px] leading-5 tracking-[-0.25px] ${styles.thinkingShimmer}`}>
                              Thinking
                            </div>
                          )}

                          {unmergedProvisionalToolCalls.length > 0 && (() => {
                            const liveSummary: WorkActivitySummary = {
                              phaseKey: phaseKeyForProvisional(unmergedProvisionalToolCalls),
                              title: describeProvisionalBatch(unmergedProvisionalToolCalls),
                              workCount: 0,
                              failedCount: 0,
                              isSingle: false,
                            };
                            return (
                              <WorkPhaseRow
                                items={[]}
                                provisionalCalls={unmergedProvisionalToolCalls}
                                summary={liveSummary}
                                open={expandedToolCalls.has(liveSummary.phaseKey)}
                                expandedKeys={expandedToolCalls}
                                onToggle={toggleToolCallExpansion}
                                showThinkingTraces={showThinkingTraces}
                                outputOf={resolveToolOutput}
                                iconOfCall={renderActivityCallIcon}
                                renderToolDetails={renderActivityToolDetails}
                                renderObservationDetails={renderActivityObservationDetails}
                                renderMarkdown={renderActivityMarkdown}
                              />
                            );
                          })()}
                        </div>
                      );
                    })()}
                    {queuedSteers?.map((steer, index) => {
                      const sameAuthorAsPrevious = steer.author.id === queuedSteers[index - 1]?.author.id;
                      const next = queuedSteers[index + 1];
                      return (
                        <div key={index} className={`flex flex-col items-end ${sameAuthorAsPrevious ? "mt-2" : "mt-5"}`}>
                          <div className={`${userBubbleClassName} opacity-60`}>
                            <MarkdownMessage message={steer.text} preserveLineBreaks />
                          </div>
                          {steer.focus && (
                            <MessageFocusChip focus={steer.focus} onOpenFocus={onOpenFocus} />
                          )}
                          {next?.author.id !== steer.author.id && (
                            <div className="mt-1 flex items-center justify-end gap-2 pr-1 text-[11px] leading-4 text-kumo-inactive">
                              {!(hideOwnUserName && steer.author.id === currentUser?.id) && (
                                <span className="font-medium">{steer.author.name}</span>
                              )}
                              {!next && <span>Not read yet</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </ReadTimeline>
                )}
              </div>

              {/* ── Bottom: input, update state, and cost ──────────────── */}
              <div className={`flex-shrink-0 bg-kumo-base ${sidebarMode ? "" : "border-t border-kumo-line"}`}>
                <div className={useConstrainedChatWidth ? "mx-auto w-full max-w-[920px]" : ""}>
                  {/* Remount all transient composer state when the conversation changes. */}
                  <ChatComposer
                    key={`${workspaceId}:${selectedChatId}`}
                    overseer={overseer}
                    ownsWorkspace={ownsWorkspace}
                    chatKey={selectedChatId}
                    createCapsuleGatekeeper={(accountId, url) =>
                      newCapsuleGatekeeper(overseer, accountId, url)
                    }
                    getOverseer={getOverseer}
                    deferToReplacementSession
                    onSend={handleSend}
                    focusOffer={focusForChat(unusedPaneFocus, selectedChatId)}
                    onFocusOfferUsed={onFocusOfferUsed}
                    latestFocusOffer={latestFocusOffer}
                    isAgentActive={isAgentActive}
                    models={availableModels}
                    selectedModel={selectedModel === null ? null : {
                      id: selectedModel,
                      name: chatAgent?.id === selectedModel ? chatAgent.name : undefined,
                    }}
                    modelsLoading={modelsLoading}
                    onModelChange={handleModelChange}
                    mode={{
                      mode: openChatMode,
                      restricted: restricted === true,
                      onModeChange: modeReadOnly
                        ? undefined
                        : (mode) => { void handleChatModeChange(mode); },
                    }}
                    pendingConsoleLogCount={pendingConsoleLogCount}
                    consoleLogPreview={consoleLogPreview}
                    consoleLogSeverity={consoleLogSeverity}
                    onConsumeConsoleLogs={onConsumeConsoleLogs}
                    onDiscardConsoleLogs={onDiscardConsoleLogs}
                    onStop={handleStop}
                    queuedSteers={queuedSteers?.map((steer) => steer.text)}
                    showThinkingTraces={showThinkingTraces}
                    onToggleThinkingTraces={toggleShowThinkingTraces}
                    draftStorageKey={currentUser && workspaceId && selectedChatId !== null
                      ? composerDraftStorageKey(
                          currentUser.id,
                          `workspace:${workspaceId}:chat:${selectedChatId}`,
                        )
                      : undefined}
                    blockedReason={sendBlockedReason}
                    draftUpdateBanner={(() => {
                      // The tray lists what the chat changed, code and requests alike, nearer
                      // the transcript they came from; the bar under it accepts or discards them
                      // all. The bar shows while there is anything to accept, and whenever the
                      // chat is forked: in Fork, before there is anything to accept.
                      const codeDraft = currentChatMetadata &&
                        (chatHasProposedChanges(currentChatMetadata) ||
                          hasPendingBlueprintProposal || branchRequests.length > 0 ||
                          (currentChatMetadata.pendingActions ?? 0) > 0 ||
                          openChatMode === "fork");
                      if (!workspaceTray && !codeDraft) return null;

                      return (
                        <>
                          {workspaceTray}
                          {codeDraft && currentChatMetadata &&
                            renderCodeDraftBar(currentChatMetadata, !workspaceTray)}
                        </>
                      );
                    })()}
                  />

                  {/* Token / cost summary. */}
                  <div className="-mt-1 flex min-h-[1.25rem] items-start justify-end gap-4 px-4 pb-1 font-mono text-[11px] leading-4 text-kumo-inactive">
                    {currentChatMetadata?.totalTokens != null && (
                      <span>
                        {currentChatMetadata.totalTokens.toLocaleString()} tokens
                      </span>
                    )}
                    {currentChatMetadata?.totalCost != null && (
                      <span>${currentChatMetadata.totalCost.toFixed(4)}</span>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* An accept came back stale: mainline advanced past this chat's pins, so the changes can
          only land after merging the gadget's current version into the chat first. */}
      <Dialog.Root
        open={staleAcceptChatId !== null}
        onOpenChange={(nextOpen) => {
          if (!isUpdatingFromMainline && !nextOpen) setStaleAcceptChatId(null);
        }}
      >
        <Dialog
          className="!z-[1000] p-0 sm:w-[440px]"
          size="sm"
        >
          <div className="flex items-start justify-between gap-4 border-b border-kumo-line px-5 py-4">
            <div className="min-w-0">
              <Dialog.Title className="text-[15px] leading-5 font-medium tracking-[-0.3px] text-kumo-default">
                The gadget changed since this draft started
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
                Someone else&apos;s changes were accepted in the meantime, so this draft&apos;s
                changes can&apos;t be applied as-is. Bring the latest changes into this draft
                first; any conflicts will be marked in the code for you (or the agent) to resolve
                before accepting again.
              </Dialog.Description>
            </div>
            <Dialog.Close
              render={(props) => (
                <WorkshopIconButton
                  {...props}
                  className="!h-7 !w-7"
                  disabled={isUpdatingFromMainline}
                  aria-label="Close"
                >
                  <X size={16} />
                </WorkshopIconButton>
              )}
            />
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-kumo-line px-5 py-3">
            <Dialog.Close
              render={(props) => (
                <WorkshopButton
                  {...props}
                  className="!h-9"
                  disabled={isUpdatingFromMainline}
                >
                  Not now
                </WorkshopButton>
              )}
            />
            <WorkshopButton
              tone="primary"
              onClick={() => { void handleUpdateFromMainline(); }}
              disabled={isUpdatingFromMainline}
              className="!h-9 min-w-[64px]"
            >
              {isUpdatingFromMainline ? "Updating..." : "Bring in latest changes"}
            </WorkshopButton>
          </div>
        </Dialog>
      </Dialog.Root>

      {unresolvedConflicts !== null && (
        <UnresolvedConflictsDialog
          conflicts={unresolvedConflicts.conflicts}
          onCancel={() => setUnresolvedConflicts(null)}
          onAcceptAnyway={() => {
            const { through } = unresolvedConflicts;
            setUnresolvedConflicts(null);
            void handleMergeChanges(through);
          }}
        />
      )}

      <DeleteConfirmationDialog
        open={deleteTarget !== null}
        title="Delete conversation?"
        description={<>This removes <span className="font-medium text-kumo-default">{deleteTarget?.title}</span>. You can&apos;t undo this.</>}
        isDeleting={isDeleting}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onConfirm={handleDeleteConfirm}
      />

      {/* The workspace latched: the affordance is gone and confirming could only error. */}
      {!restricted && autoApproveConfirm && (
        <AutoApproveConfirmDialog
          open
          actionLabel={autoApproveConfirm.actionLabel}
          resourceTitle={autoApproveConfirm.resourceTitle}
          isProcessing={processingActions.has(autoApproveConfirm.actionId)}
          onOpenChange={(open) => {
            if (!open) setAutoApproveConfirm(null);
          }}
          onConfirm={async () => {
            const { actionId, gatekeeperId, actionKind } = autoApproveConfirm;
            if (await alwaysApproveTag(actionId, gatekeeperId, actionKind)) {
              setAutoApproveConfirm(null);
            }
          }}
        />
      )}

      {creationAccountModal}

      {/* Accept flow for an agent connection request: pre-seeds the gatekeeper modal and, on
          creation, finalizes the request so the agent resumes. */}
      {/* Each render's callbacks name the request shown then: a creation finishing after the
          modal has moved on to another request still finalizes, and closes, its own. */}
      <GatekeeperModal
        open={connectionAccept !== null}
        onClose={() => closeConnectionAccept(connectionAccept?.requestId)}
        getOverseer={getOverseer}
        overseer={overseer}
        onCreated={(gk, id) => handleConnectionCreated(connectionAccept, gk, id)}
        initialVendorId={connectionAccept?.vendorId}
        initialResourceUrl={connectionAccept?.resourceUrl}
        initialResourceTypeId={connectionAccept?.resourceTypeId}
        initialResourceUrlPattern={connectionAccept?.resourceUrlPattern}
      />
      <OutOfCreditsModal
        open={usageModalOpen}
        onClose={() => setUsageModalOpen(false)}
      />
    </div>
  );
}

export default ChatInterface;
