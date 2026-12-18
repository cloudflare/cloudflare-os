import { getResourceTypeId } from "@gadgets/workshop-shared/gatekeeper";
import {
  useState,
  useEffect,
  useId,
  useRef,
  useMemo,
  useCallback,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { DropdownMenu, useKumoToastManager } from "@cloudflare/kumo";
import { Brain, DotsThree, File as FileIcon } from "@phosphor-icons/react";
import { RpcStub } from "capnweb";
import type {
  AiChatAuthorInfo,
  ChatMessageOptions,
  OutputFormatOffer,
  Overseer,
  SlashCommandChoice,
  SlashCommandRequest,
} from "@gadgets/workshop-shared/api";
import { isTransientRpcError } from "../../../rpcErrors";
import { slashCommandTokenKey } from "./slash-commands/slashCommandInput";
import {
  ComposerMirror, composerTextareaClass, type ComposerMirrorHandle, type MirrorToken,
} from "./inline-items/ComposerMirror";
import {
  snapCaretOutOfRanges, type ComposerRange,
} from "../../../components/chat/composer-tokens";
import CapsuleOverlay from "../../../CapsuleOverlay";
import type { SelectableItem } from "../../../ResourcePicker";
import GatekeeperModal from "../../../GatekeeperModal";
import { formatIconDataUrl } from "../../../components/format/formatIconImage";
import ComposerFormatMenuItems from "../../../components/format/ComposerFormatMenuItems";
import { WorkshopIconButton } from "../../../components/WorkshopControls";
import { handlePickerKeyDown } from "../../../pickerNavigation";
import { useAuthenticatedApi } from "../../../AuthContext";
import { useVendorBranding } from "../../../useVendorBranding";
import { useSlashCommandPicker } from "./slash-commands/SlashCommandPicker";
import { isImeComposing } from "../../../keyboardEvent";
import { ComposerAttachmentTray } from "./attachments/ComposerAttachmentTray";
import { useComposerAttachmentDrop } from "./attachments/useComposerAttachmentDrop";
import {
  MAX_COMPOSER_ATTACHMENTS,
  useComposerAttachments,
} from "./attachments/useComposerAttachments";
import { CapturedConsoleLogsPrompt } from "./CapturedConsoleLogsPrompt";
import ComposerAddMenu from "./ComposerAddMenu";
import { ComposerDictationButton } from "./ComposerDictationButton";
import { ComposerDictationStrip } from "./ComposerDictationStrip";
import { ComposerModelSelector, type SelectedModel } from "./ComposerModelSelector";
import { ComposerModeSelector, type ComposerMode } from "./ComposerModeSelector";
import { ComposerProjectPicker, type ComposerProject } from "./ComposerProjectPicker";
import { useComposerDraft } from "./draft/useComposerDraft";
import { buildComposerSubmission } from "./composerSubmission";
import {
  applyComposerTextEdit,
  insertComposerFormat,
  removeComposerDocumentToken,
  resolveComposerSlashCommand,
  type ComposerDocument,
} from "./composerDocument";
import { useComposerResources, type CreatedCapsuleGatekeeper } from "./useComposerResources";
import { useComposerEditorLayout } from "./useComposerEditorLayout";
import { FocusChip } from "../../gadget-focus/FocusChip";
import { messageFocusOf, type FocusOffer } from "../../gadget-focus/paneFocus";
import { appendDictatedText, useComposerDictation } from "./useComposerDictation";
import styles from "./ChatComposer.module.css";

// A capsule's text begins with an em space, which reserves the box the mirror paints the vendor
// logo into, and a no-break space, which is the gap between the logo and the title. The word
// joiner keeps the two spaces (and the title) on one line, since the logo must not wrap away from
// what it labels.
const CAPSULE_LOGO_SLOT = "\u2003\u2060\u00a0";

function firstAccountIndex(items: readonly SelectableItem[]): number {
  const index = items.findIndex((item) => item.type === "account");
  return index > 0 ? index : 0;
}

const applyStateAction = <T,>(value: T, action: SetStateAction<T>): T =>
  typeof action === "function" ? (action as (previous: T) => T)(value) : action;

export const ChatComposer = ({
  createCapsuleGatekeeper,
  getOverseer,
  overseer,
  ownsWorkspace,
  deferToReplacementSession,
  onSend,
  focusOffer,
  onFocusOfferUsed,
  latestFocusOffer,
  isAgentActive,
  models,
  selectedModel,
  modelsLoading,
  onModelChange,
  mode,
  project,
  pendingConsoleLogCount = 0,
  consoleLogPreview = "",
  consoleLogSeverity = "info",
  onConsumeConsoleLogs = () => "",
  onDiscardConsoleLogs = () => {},
  newChat = false,
  offerFormats = false,
  autoFocus = false,
  minRows = 2,
  seedText,
  seedNonce,
  draftStorageKey,
  draftUpdateBanner,
  blockedReason,
  chatKey,
  onStop,
  queuedSteers,
  showThinkingTraces = true,
  onToggleThinkingTraces,
}: {
  createCapsuleGatekeeper: (
    accountId: number,
    url: string,
  ) => Promise<CreatedCapsuleGatekeeper | null>;
  /**
   * Returns an overseer stub, used by the attach modal to create gatekeepers. Can be async
   * to support lazy provisional-gadget creation on the Home page.
   */
  getOverseer: () => Promise<RpcStub<Overseer>> | RpcStub<Overseer>;
  /** Live overseer when composing inside an existing workspace, for `ownerOnly` connect warnings. */
  overseer?: RpcStub<Overseer>;
  /** Whether the user owns the workspace, for the attach modal (see GatekeeperModal's). */
  ownsWorkspace?: boolean;
  /** Whether a restart replaces the session `getOverseer` returns (see useComposerResources). */
  deferToReplacementSession?: boolean;
  onSend: (
    message: string | SlashCommandRequest,
    modelId: string | null,
    options: ChatMessageOptions,
  ) => Promise<void> | void;
  /**
   * What the user is focused on, sent with the message unless they dismiss its chip. Offer only a
   * focus the message's chat accepts. A slash command never carries it.
   */
  focusOffer?: FocusOffer;
  /**
   * A message was sent while `focusOffer` was this one, with its chip or without. Each offer goes
   * with one message at most, so stop offering it: a follow-up on the same topic doesn't need it.
   */
  onFocusOfferUsed?: (offerId: number) => void;
  /**
   * The last focus offer made, offered here or not: a message sent turns down each made up to it,
   * which a pane shown again would offer anew. `focusOffer`'s when not given.
   */
  latestFocusOffer?: number;
  isAgentActive: boolean;
  models: AiChatAuthorInfo[];
  selectedModel: SelectedModel;
  /** True until `models` and the model a new chat starts on have loaded. */
  modelsLoading?: boolean;
  onModelChange: (modelId: string | null) => void;
  /** The chat's mode, or for a new chat the mode it starts in, shown beside the model. */
  mode?: ComposerMode;
  /** The project the chat is in, shown before the mode. */
  project?: ComposerProject;
  pendingConsoleLogCount?: number;
  consoleLogPreview?: string;
  consoleLogSeverity?: "error" | "warn" | "info";
  onConsumeConsoleLogs?: () => string;
  onDiscardConsoleLogs?: () => void;
  newChat?: boolean;
  /**
   * Whether the composer offers the deployment's standard formats. A chosen format rides along as
   * an instruction on the message; it does not change which workspace is created. Only meaningful
   * with `newChat`, since a format names something to build rather than something to say.
   */
  offerFormats?: boolean;
  autoFocus?: boolean;
  /** Minimum number of textarea rows at rest. Defaults to 2. */
  minRows?: number;
  /** Optional starter text to drop into the composer (e.g. a gatekeeper app's prompt). Applied
   * whenever `seedNonce` changes, so the same text can be re-seeded by bumping the nonce. */
  seedText?: string;
  seedNonce?: number;
  /** Session-storage key used to recover this composer's draft prompt after a page refresh. */
  draftStorageKey?: string;
  /** Optional label for the attach menu item. */
  attachLabel?: string;
  draftUpdateBanner?: ReactNode;
  /** When set, the composer is disabled and shows this message — the user must resolve something
   * (e.g. accept/deny a pending connection request) before they can type or send. */
  blockedReason?: string;
  /** Identity of the chat the composer is bound to; a change clears chat-scoped hints. */
  chatKey?: number | null;
  /** Stops the agent; rejects, once the failure is reported, if it could not. */
  onStop?: () => Promise<void>;
  /** Texts of the steers queued for the agent, which Stop moves into the draft. */
  queuedSteers?: readonly string[];
  showThinkingTraces?: boolean;
  onToggleThinkingTraces?: () => void;
  /** Show the "Pre-approve actions" menu item (only when there are uncovered candidates). */
  /** Open the pre-approval dialog (owned by the parent). */
  /** Called after a gatekeeper is connected via the attach flow, so the parent can refresh the
   * pre-approval catalog and proactively offer to pre-approve its actions. */
}) => {
  const toasts = useKumoToastManager();
  const {
    attachments: pendingAttachments,
    addFiles,
    clearSentAttachments,
    removeAttachment,
  } = useComposerAttachments({
    getOverseer,
    onError: (message) => toasts.add({ title: message, variant: "error" }),
  });
  const {
    beginSend: beginDraftSend,
    commitDocumentEdit,
    completeSend: completeDraftSend,
    document: composerDocument,
    getDocumentSnapshot,
    presentationRequest: draftPresentationRequest,
    recordEdit: recordDraftEdit,
    replaceDocument: replaceComposerDocument,
    updateDocument: updateComposerDocument,
  } = useComposerDraft({
    storageKey: draftStorageKey,
    logoSlot: CAPSULE_LOGO_SLOT,
  });
  const {
    text: inputValue,
    capsules,
    formats: formatTokens,
    command: selectedSlashCommand,
  } = composerDocument;
  const setInputValue: Dispatch<SetStateAction<string>> = (action) => {
    updateComposerDocument((previous) => ({
      ...previous,
      text: applyStateAction(previous.text, action),
    }));
  };
  const [isSending, setIsSending] = useState(false);
  // The focus offer the user dismissed for the message being written.
  const [dismissedFocusOffer, setDismissedFocusOffer] = useState<number | null>(null);
  const offeredFocus = focusOffer && focusOffer.offerId !== dismissedFocusOffer && !selectedSlashCommand
    ? focusOffer
    : undefined;
  // Set by Stop until the agent goes idle: a steer sent meanwhile would be refused.
  const [isStopping, setIsStopping] = useState(false);
  if (isStopping && !isAgentActive) setIsStopping(false);
  const [catalogVersion, setCatalogVersion] = useState(0);
  // The chat the "may not have been sent" hint belongs to; the render condition scopes it, and
  // leaving the chat dismisses it.
  const [sendHiccup, setSendHiccup] = useState<{ chatKey?: number | null } | null>(null);
  useEffect(() => setSendHiccup(null), [chatKey]);
  // The caret the slash command picker parses at. Deliberately updated only when it moves to a
  // different command token (see `syncPickerCaret`): the mirror owns the caret the user sees,
  // so ordinary caret movement doesn't have to re-render the composer.
  const [cursorPosition, setCursorPosition] = useState(0);
  const pickerCaretRef = useRef<{key: string | null; text: string}>({key: null, text: ""});
  const { authenticatedApi } = useAuthenticatedApi();
  const vendorBranding = useVendorBranding(authenticatedApi);
  const selectedSlashCommandRef = useRef(selectedSlashCommand);
  selectedSlashCommandRef.current = selectedSlashCommand;
  const sendInFlightRef = useRef(false);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  // Configure… toasts never time out, and their action needs this composer, so it closes them,
  // each with the close of the manager that added it (useKumoToastManager is new every render).
  const configureToastsRef = useRef(new Map<string, () => void>());
  const [overlayIndex, setOverlayIndex] = useState(0);
  const overlayItemsRef = useRef<SelectableItem[]>([]);
  const overlayActivateRef = useRef<((index: number) => void) | null>(null);
  // Once the user moves the overlay's selection, the default stops applying.
  const overlayNavigatedRef = useRef(false);
  const navigateOverlay: Dispatch<SetStateAction<number>> = (index) => {
    overlayNavigatedRef.current = true;
    setOverlayIndex(index);
  };
  // Accounts arrive from a subscription, so they can land after the panel first renders.
  const handleOverlayItems = useCallback((items: SelectableItem[]) => {
    overlayItemsRef.current = items;
    if (!overlayNavigatedRef.current) setOverlayIndex(firstAccountIndex(items));
  }, []);

  // Refs for the mirror div and the textarea wrapper.
  const wrapperRef = useRef<HTMLDivElement>(null);
  const promptCardRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<ComposerMirrorHandle>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const connectionCreatedRef = useRef<() => void>(() => {});

  // Keep inputValue in a ref so handleCursorChange can read it without re-binding.
  const inputValueRef = useRef(inputValue);
  inputValueRef.current = inputValue;
  const {
    activeUrl,
    attachCreated,
    attachModalOpen,
    attachModalPrefill,
    closeAttachModal,
    createCapsule,
    dismissUrl,
    isCreatingResource,
    openAttachModal,
    refineUrl,
    scanAt: scanForResourceUrl,
  } = useComposerResources({
    createCapsuleGatekeeper,
    getOverseer,
    deferToReplacementSession,
    getDocumentSnapshot,
    commitDocumentEdit,
    capsuleTokenText: (description, vendorId) =>
      (vendorId && vendorBranding.get(vendorId)?.logoUrl ? CAPSULE_LOGO_SLOT : "") +
      description.title,
    onConnectionCreated: () => connectionCreatedRef.current(),
    onSelectionRequest: (selection, documentRevision, options) => {
      requestAnimationFrame(() => {
        if (getDocumentSnapshot().documentRevision !== documentRevision) return;
        const textarea = composerTextareaRef.current;
        if (!textarea) return;
        if (options?.ifFocused && document.activeElement !== textarea) return;
        textarea.focus();
        textarea.setSelectionRange(selection.start, selection.end);
        syncPickerCaret(selection.end);
      });
    },
    onError: (title, description, configure) => {
      const toastId: string = toasts.add({
        title,
        description,
        variant: "error",
        // A toast offering an action stays until the user acts on it or dismisses it.
        timeout: configure ? 0 : undefined,
        actions: configure && [{
          children: "Configure…",
          onClick: () => {
            configureToastsRef.current.delete(toastId);
            toasts.close(toastId);
            configure();
          },
        }],
      });
      if (configure) configureToastsRef.current.set(toastId, () => toasts.close(toastId));
    },
  });
  const {
    resizeTextarea,
    syncMirrorScroll,
    urlLineOffset,
  } = useComposerEditorLayout({
    textareaRef: composerTextareaRef,
    wrapperRef,
    mirrorRef,
    text: inputValue,
    activeTextOffset: activeUrl?.start,
    minRows,
    maxRows: newChat ? 10 : 4,
  });
  const {
    canAttachMore,
    isActive: isAttachmentDragActive,
    onDragEnter: handleAttachmentDragEnter,
    onDragLeave: handleAttachmentDragLeave,
    onDragOver: handleAttachmentDragOver,
    onDrop: handleAttachmentDrop,
  } = useComposerAttachmentDrop({
    attachmentCount: pendingAttachments.length,
    maxAttachments: MAX_COMPOSER_ATTACHMENTS,
    onFilesDropped: (files) => void addFiles(files),
  });

  useEffect(() => {
    if (!draftPresentationRequest) return;
    const frame = requestAnimationFrame(() => {
      if (inputValueRef.current !== draftPresentationRequest.text) return;
      const textarea = composerTextareaRef.current;
      if (!textarea) return;
      if (autoFocus) textarea.focus();
      textarea.setSelectionRange(
        draftPresentationRequest.text.length,
        draftPresentationRequest.text.length,
      );
      resizeTextarea(textarea);
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, draftPresentationRequest, minRows, newChat]);

  // Seed the composer from outside (a gatekeeper app's prompt). Re-runs whenever the nonce
  // changes so the same text can be seeded twice. Focus + move the cursor to the end.
  useEffect(() => {
    if (seedNonce === undefined) return;
    recordDraftEdit();
    const text = seedText ?? "";
    replaceComposerDocument({ text, capsules: [], formats: [], command: null });
    requestAnimationFrame(() => {
      const ta = composerTextareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      resizeTextarea(ta);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedNonce]);
  const capsulesRef = useRef(capsules);
  capsulesRef.current = capsules;
  // Reset overlay selection when the overlay appears or changes URL, preferring a connected account
  // so Tab never reaches for "Connect new account" first.
  useEffect(() => {
    setOverlayIndex(firstAccountIndex(overlayItemsRef.current));
    overlayNavigatedRef.current = false;
  }, [activeUrl]);

  const isBlocked = !!blockedReason;
  // Puts dictated words after the draft.
  const addToDraft = (words: string) => {
    if (!words) return;
    recordDraftEdit();
    setInputValue((draft) => appendDictatedText(draft, words));
  };
  // Back to the draft, with the caret at its end, for a user about to read or edit it.
  const returnToDraft = () => requestAnimationFrame(() => {
    const textarea = composerTextareaRef.current;
    if (!textarea) return;
    textarea.focus();
    moveCaret(textarea.value.length);
  });
  const dictation = useComposerDictation({
    disabled: isBlocked || isSending,
    chatKey,
    draftStorageKey,
    seedNonce,
    onFinish: (words) => {
      addToDraft(words);
      returnToDraft();
    },
    onReady: () => toasts.add({
      title: "Voice typing is ready",
      description: "Select the microphone to start.",
      variant: "success",
    }),
    onError: (title) => toasts.add({ title, variant: "error" }),
  });
  const dictatedText = (dictation.words.final + dictation.words.interim).trim();
  const showDictation = dictation.status === "listening" || dictation.status === "finishing" ||
    dictatedText !== "";
  const dictatedTextId = useId();
  // Adds the words dictation shows now, and returns the document that holds them, since
  // inputValueRef and the token refs catch up only on the next render.
  const addDictation = () => {
    addToDraft(dictation.take());
    return getDocumentSnapshot().document;
  };

  // A disabled textarea stops firing mouse events, so drop the hover state the token hit-testing
  // below leaves behind; otherwise the cursor outlives `disabled:cursor-not-allowed`.
  useEffect(() => {
    if (!isBlocked) return;
    mirrorRef.current?.setHoveredToken(null);
    if (composerTextareaRef.current) composerTextareaRef.current.style.cursor = "";
  }, [isBlocked]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const configureToasts = configureToastsRef.current;
    return () => {
      for (const close of configureToasts.values()) close();
      configureToasts.clear();
    };
  }, []);

  // Ranges the caret addresses as single units: resource capsules and the resolved command. Read
  // from refs so callbacks scheduled off a render (rAF, awaited RPC) see current positions.
  const currentTokenRanges = (): ComposerRange[] => {
    const command = selectedSlashCommandRef.current;
    return [
      ...capsulesRef.current.map(({start, length}) => ({start, length})),
      ...(command ? [{start: command.start, length: command.length}] : []),
      ...formatTokensRef.current.map(({start, length}) => ({start, length})),
    ];
  };

  // The picker parses at the caret, but only its token matters, so refresh its copy of the caret
  // when that changes rather than on every movement. Plain caret movement then re-renders nothing.
  const syncPickerCaret = (position: number) => {
    const text = inputValueRef.current;
    const key = slashCommandTokenKey(text, position);
    if (key !== pickerCaretRef.current.key || text !== pickerCaretRef.current.text) {
      pickerCaretRef.current = {key, text};
      setCursorPosition(position);
    }
  };

  const moveCaret = (position: number) => {
    const textarea = composerTextareaRef.current;
    if (!textarea) return;
    textarea.setSelectionRange(position, position);
    syncPickerCaret(position);
  };

  const currentComposerDocument = (): ComposerDocument => ({
    text: inputValueRef.current,
    capsules: capsulesRef.current,
    formats: formatTokensRef.current,
    command: selectedSlashCommandRef.current,
  });

  const commitComposerDocument = (document: ComposerDocument) => {
    replaceComposerDocument(document);
  };

  const removeTokenAt = (range: ComposerRange) => {
    recordDraftEdit();
    const transition = removeComposerDocumentToken(currentComposerDocument(), range);
    commitComposerDocument(transition.document);
    requestAnimationFrame(() => moveCaret(transition.caret));
  };

  // Hit-tests the pointer against the mirror's token spans, which lay out identically to the
  // textarea's text.
  const tokenAtPoint = (clientX: number, clientY: number):
      {start: number; edge: number} | null => {
    // Hit-testing forces layout, so avoid it in the common case with no tokens.
    if (capsulesRef.current.length === 0 && !selectedSlashCommandRef.current
        && formatTokensRef.current.length === 0) {
      return null;
    }
    return mirrorRef.current?.tokenAtPoint(clientX, clientY) ?? null;
  };

  // Completing a command leaves the `/name` text in place (only its color changes) and parks the
  // caret past it so the next keystroke doesn't grow the token.
  const applySlashCommandSelection = useCallback((
      choice: SlashCommandChoice, tokenStart: number, tokenEnd: number) => {
    recordDraftEdit();
    const commandText = `/${choice.name}`;
    const transition = resolveComposerSlashCommand(
      currentComposerDocument(), choice, tokenStart, tokenEnd, commandText,
    );
    commitComposerDocument(transition.document);
    requestAnimationFrame(() => {
      composerTextareaRef.current?.focus();
      moveCaret(transition.caret);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keeps the resolved command anchored to its text when text is inserted or removed before it.
  const slashCommandPicker = useSlashCommandPicker({
    inputValue,
    cursorPosition,
    selectedCommand: selectedSlashCommand?.choice ?? null,
    disabled: isBlocked,
    anchorRef: promptCardRef,
    getOverseer,
    onSelect: applySlashCommandSelection,
    chatExists: !newChat,
  });

  connectionCreatedRef.current = () => {
    slashCommandPicker.invalidateCatalog();
    setCatalogVersion((current) => current + 1);
  };

  const handleSend = async () => {
    if (sendInFlightRef.current || isSending || isBlocked) return;
    // Send includes the words dictation shows, as part of the draft, so a failed send keeps them.
    const draft = addDictation();
    setSendHiccup(null);
    const attachmentsSnapshot = pendingAttachments;
    const readyAttachments = attachmentsSnapshot
      .filter((attachment) => attachment.uploadState === "ready" && attachment.ref)
      .map((attachment) => attachment.ref!);
    const hasUploadingAttachment = attachmentsSnapshot.some((attachment) => attachment.uploadState === "uploading");
    const hasFailedAttachment = attachmentsSnapshot.some((attachment) => attachment.uploadState === "error");

    if (!draft.text.trim() && !draft.command && readyAttachments.length === 0) return;
    if (hasUploadingAttachment) {
      toasts.add({ title: "Please wait for attachment uploads to finish", variant: "error" });
      return;
    }
    if (hasFailedAttachment) {
      toasts.add({ title: "Remove failed attachment uploads before sending", variant: "error" });
      return;
    }
    if (isCreatingResource) {
      toasts.add({ title: "Please wait for the resource connection to finish", variant: "error" });
      return;
    }

    sendInFlightRef.current = true;
    setIsSending(true);
    const draftSend = beginDraftSend();
    try {
      const submissionResult = buildComposerSubmission({
        document: draft,
        hasAttachments: readyAttachments.length > 0,
      });
      if (!submissionResult.ok) {
        toasts.add({ title: "Slash commands cannot include resources or attachments", variant: "error" });
        return;
      }
      const { message, capsules: capsuleSpecifiers, formats: formatRefs } =
        submissionResult.submission;

      await onSend(message, selectedModel?.id ?? null, {
        capsules: capsuleSpecifiers,
        attachments: readyAttachments.length ? readyAttachments : undefined,
        formats: formatRefs,
        focus: offeredFocus && typeof message === "string" ? messageFocusOf(offeredFocus.focus) : undefined,
      });
      clearSentAttachments(attachmentsSnapshot);
      // The offers made by the time it was sent were this message's, sent or dismissed; one that
      // arrived meanwhile still stands. A slash command never carries the focus (its chip is
      // hidden), so it leaves the offers be.
      const spent = latestFocusOffer ?? focusOffer?.offerId;
      if (spent !== undefined && typeof message === "string") onFocusOfferUsed?.(spent);
      if (!completeDraftSend(draftSend)) return;
      replaceComposerDocument({ text: "", capsules: [], formats: [], command: null });
    } finally {
      sendInFlightRef.current = false;
      if (mountedRef.current) setIsSending(false);
    }
  };

  const submitMessage = () => {
    const submittedChatKey = chatKey;
    void handleSend().catch((err) => {
      if (isTransientRpcError(err)) {
        setSendHiccup({ chatKey: submittedChatKey });
      } else {
        // The onSend handlers log the RPC failures they see; this is the only report for
        // anything handleSend itself throws before reaching them.
        console.error("Failed to send chat message:", err);
      }
    });
  };

  const handleStop = () => {
    if (!onStop) return;
    setIsStopping(true);
    if (queuedSteers?.length) {
      recordDraftEdit();
      setInputValue([inputValue.trimEnd(), ...queuedSteers].filter(Boolean).join("\n\n"));
    }
    // A failed Stop may still have dropped the steers on the server, so the draft keeps them, and
    // Stop can be pressed again.
    onStop().catch(() => {
      if (mountedRef.current) setIsStopping(false);
    });
  };

  const handleAttachLogs = () => {
    const formatted = onConsumeConsoleLogs();
    recordDraftEdit();
    setInputValue((prev) => prev + "\n\n" + formatted);
  };

  const handleAttachOpen = () => {
    const position = composerTextareaRef.current?.selectionStart ?? inputValueRef.current.length;
    openAttachModal(snapCaretOutOfRanges(position, currentTokenRanges(), "nearest"));
  };

  const addMenuCaretRef = useRef(0);
  const rememberAddMenuCaret = () => {
    const position = composerTextareaRef.current?.selectionStart ?? inputValueRef.current.length;
    addMenuCaretRef.current = snapCaretOutOfRanges(position, currentTokenRanges(), "nearest");
  };

  const selectSkillFromAddMenu = (choice: SlashCommandChoice) => {
    if (selectedSlashCommandRef.current) return;
    const position = Math.min(addMenuCaretRef.current, inputValueRef.current.length);
    applySlashCommandSelection(choice, position, position);
  };

  const handleInputChange = (newValue: string, editCursorPos?: number) => {
    const transition = applyComposerTextEdit(
      currentComposerDocument(), newValue, editCursorPos,
    );
    if (transition.rejected) {
      const textarea = composerTextareaRef.current;
      if (textarea) {
        textarea.value = transition.document.text;
        textarea.setSelectionRange(transition.caret, transition.caret);
      }
      return;
    }

    recordDraftEdit();
    commitComposerDocument(transition.document);
    if (transition.caret !== undefined) {
      const caret = transition.caret;
      requestAnimationFrame(() => moveCaret(caret));
    }
  };

  // Detect whether the cursor is currently inside a URL in the input text.
  // Called on every cursor movement (select, click, keyup).
  const handleCursorChange = () => {
    const textarea = composerTextareaRef.current;
    if (!textarea) return;

    // A click, Home/End, or a word jump can land the caret inside a token; bounce it to the
    // closer edge. Ranged selections are left alone.
    let cursorPos = textarea.selectionStart;
    if (cursorPos === textarea.selectionEnd) {
      const snapped = snapCaretOutOfRanges(cursorPos, currentTokenRanges(), "nearest");
      if (snapped !== cursorPos) {
        cursorPos = snapped;
        textarea.setSelectionRange(snapped, snapped);
      }
    }
    syncPickerCaret(cursorPos);

    scanForResourceUrl(cursorPos);
  };

  // Formats named in the message are inline tokens like capsules, addressed by the caret as one
  // unit. There can be several, and where each sits says which part of the request it belongs to,
  // so they stay in the text rather than becoming a separate field.
  const formatTokensRef = useRef(formatTokens);
  formatTokensRef.current = formatTokens;

  // A format is only context on the message, so it coexists with everything else the composer can
  // carry, including a slash command ("/writing-review turn this into a Doc").
  const canChooseFormat = offerFormats;

  // Inserted at the caret, like a capsule, so the noun lands in the sentence that needs it.
  const chooseFormat = async (format: OutputFormatOffer) => {
    const logo = await formatIconDataUrl(format.output.icon);
    const value = inputValueRef.current;
    // The menu takes focus, but the textarea keeps its last selection; falling back to the end is
    // right for the case where it was never focused at all.
    const caret = Math.min(composerTextareaRef.current?.selectionStart ?? value.length, value.length);
    const at = snapCaretOutOfRanges(caret, currentTokenRanges(), "nearest");
    const transition = insertComposerFormat(
      currentComposerDocument(),
      at,
      { noun: format.output.noun, icon: format.output.icon, logo },
      (logo ? CAPSULE_LOGO_SLOT : "") + format.output.noun,
    );
    if (!transition) return;
    recordDraftEdit();
    commitComposerDocument(transition.document);
    requestAnimationFrame(() => {
      composerTextareaRef.current?.focus();
      moveCaret(transition.caret);
    });
  };

  // What the mirror paints as objects rather than text. Memoized because the composer re-renders for
  // plenty of reasons that leave the text alone (attachments, agent activity, menus).
  const mirrorTokens = useMemo<MirrorToken[]>(() => [
    ...capsules.map(({start, length, vendorId}) => ({
      kind: "capsule" as const,
      start,
      length,
      // Painted into the em space the token starts with, so it costs no layout.
      logoUrl: inputValue.startsWith(CAPSULE_LOGO_SLOT, start) && vendorId
        ? vendorBranding.get(vendorId)?.logoUrl
        : undefined,
    })),
    ...(selectedSlashCommand ? [{
      kind: "command" as const,
      start: selectedSlashCommand.start,
      length: selectedSlashCommand.length,
      label: selectedSlashCommand.choice.name,
      description: selectedSlashCommand.choice.description,
      providerLabel: selectedSlashCommand.choice.providerLabel,
      resourceLabel: selectedSlashCommand.choice.resourceLabel,
    }] : []),
    ...formatTokens.map(({start, length, logo}) => ({
      kind: "capsule" as const,
      start,
      length,
      logoUrl: inputValue.startsWith(CAPSULE_LOGO_SLOT, start) ? logo : undefined,
    })),
  ], [capsules, formatTokens, inputValue, selectedSlashCommand, vendorBranding]);

  const hasReadyAttachment = pendingAttachments.some(
    (attachment) => attachment.uploadState === "ready" && attachment.ref,
  );
  const hasUnreadyAttachment = pendingAttachments.some(
    (attachment) => attachment.uploadState !== "ready",
  );
  const messageText = appendDictatedText(inputValue, dictatedText);
  const canSend = !isSending && !isAgentActive && !isBlocked &&
    (messageText.trim().length > 0 || selectedSlashCommand !== null || hasReadyAttachment) &&
    !hasUnreadyAttachment && !isCreatingResource;
  // While the agent works, a plain message steers it (see ChatInterface's handleSend).
  const canSteer = isAgentActive && !isSending && !isStopping && !isBlocked &&
    messageText.trim().length > 0 && selectedSlashCommand === null && capsules.length === 0 &&
    formatTokens.length === 0 && pendingAttachments.length === 0 && !isCreatingResource;
  return (
    // isolation: isolate contains z-indexes used inside the composer (the
    // captured-log floating chip with z-10, the textarea/mirror with z-[1])
    // so they can't paint on top of body-level portaled popovers like the
    // model picker dropdown opening above the composer.
    <div className="relative isolate px-2 py-2 sm:px-4 sm:py-4">
      <input
        ref={attachmentInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length > 0) void addFiles(files);
        }}
      />
      <CapturedConsoleLogsPrompt
        count={pendingConsoleLogCount}
        preview={consoleLogPreview}
        severity={consoleLogSeverity}
        onAttach={handleAttachLogs}
        onDiscard={onDiscardConsoleLogs}
      />

      {/* Prompt card. Brighter than the page surface (kumo-control vs kumo-base) and gently lifted
          with a soft neutral shadow so the composer reads as a distinct surface instead of blending
          into the canvas; the lift intensifies a touch on focus. */}
      <div
        ref={promptCardRef}
        className="relative overflow-visible rounded-2xl bg-kumo-control shadow-md ring ring-kumo-hairline shadow-black/4 transition-shadow duration-150 ease-out focus-within:shadow-lg"
        onDragEnter={handleAttachmentDragEnter}
        onDragOver={handleAttachmentDragOver}
        onDragLeave={handleAttachmentDragLeave}
        onDrop={handleAttachmentDrop}
      >
        {isAttachmentDragActive && (
          <div className={`themed-inset-outline pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-2xl border-2 border-solid p-4 backdrop-blur-[1px] transition-[opacity,transform] duration-150 ease-out ${canAttachMore ? "border-kumo-brand/55 bg-kumo-brand/10" : "border-kumo-warning/60 bg-kumo-warning/10"}`}>
            <div className={`themed-floating-shadow flex items-center gap-2 rounded-full border bg-kumo-base/90 px-3 py-2 text-[13px] font-medium leading-4 tracking-[-0.2px] text-kumo-default ${canAttachMore ? "border-kumo-brand/25" : "border-kumo-warning/30"}`}>
              <span className={`grid h-7 w-7 place-items-center rounded-full ${canAttachMore ? "bg-kumo-brand/12 text-kumo-brand" : "bg-kumo-warning/15 text-kumo-warning"}`}>
                <FileIcon size={16} weight="duotone" />
              </span>
              {canAttachMore ? "Drop files to attach" : "Messages are limited to 5 attachments"}
            </div>
          </div>
        )}
        {draftUpdateBanner}
        {sendHiccup && sendHiccup.chatKey === chatKey && (
          <div className="px-4 pt-2 text-xs text-kumo-warning">
            {/* Composers without a chatKey (new-chat, home page) have no thread to check. */}
            {chatKey != null
              ? "Connection hiccup — your message may not have been sent. Check the thread, then try again; if it keeps failing, reload the page."
              : "Connection hiccup — your message may not have been sent. Try again; if it keeps failing, reload the page."}
          </div>
        )}
        <ComposerAttachmentTray
          attachments={pendingAttachments}
          disabled={isSending}
          onRemove={removeAttachment}
        />
        {offeredFocus && (
          <div className="flex px-3 pt-2.5">
            <FocusChip
              focus={offeredFocus.focus}
              disabled={isSending}
              onDismiss={() => {
                setDismissedFocusOffer(offeredFocus.offerId);
                // The button goes away with the chip, so keyboard focus moves on to the message.
                composerTextareaRef.current?.focus();
              }}
            />
          </div>
        )}
        {/* Textarea */}
        <div className="relative px-4 pb-2.5 pt-3">
          {slashCommandPicker.popup}
          {/* The resolved command is marked by color alone, so announce it for screen readers. */}
          <div className="sr-only" aria-live="polite">
            {slashCommandPicker.status ||
              (selectedSlashCommand
                ? `Slash command /${selectedSlashCommand.choice.name} from ${selectedSlashCommand.choice.providerLabel} is ready to send`
                : "")}
          </div>
          <div ref={wrapperRef} className={styles.capsuleInputWrapper}>
            {activeUrl && (
              <CapsuleOverlay
                url={activeUrl.text}
                onSelectAccount={(accountId, vendorId, resource) => {
                  void createCapsule({ accountId, vendorId, resourceUrlPattern: resource.urlPattern, resourceTypeId: getResourceTypeId(resource) });
                }}
                onRefine={refineUrl}
                onDismiss={dismissUrl}
                lineOffset={urlLineOffset}
                activeIndex={overlayIndex}
                onItems={handleOverlayItems}
                activateRef={overlayActivateRef}
              />
            )}
            <ComposerMirror
              ref={mirrorRef}
              value={inputValue}
              tokens={mirrorTokens}
              disabled={isBlocked}
            />
            <textarea
              value={inputValue}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={slashCommandPicker.open}
              aria-controls={slashCommandPicker.open ? slashCommandPicker.listboxId : undefined}
              aria-activedescendant={slashCommandPicker.activeDescendant}
              aria-describedby={showDictation ? dictatedTextId : undefined}
              onChange={(e) => {
                handleInputChange(e.target.value, e.target.selectionStart ?? 0);
                syncPickerCaret(e.target.selectionStart ?? 0);
                requestAnimationFrame(handleCursorChange);
                // Auto-resize after value change
                resizeTextarea(e.target);
                syncMirrorScroll(e.target);
              }}
              onSelect={handleCursorChange}
              onClick={handleCursorChange}
              onKeyUp={handleCursorChange}

              onMouseDown={(e) => {
                if (e.button !== 0) return;
                const token = tokenAtPoint(e.clientX, e.clientY);
                if (!token) return;
                e.preventDefault();
                e.currentTarget.focus();
                moveCaret(token.edge);
              }}
              onMouseMove={(e) => {
                const token = tokenAtPoint(e.clientX, e.clientY);
                mirrorRef.current?.setHoveredToken(token?.start ?? null);
                const cursor = token ? "default" : "";
                if (e.currentTarget.style.cursor !== cursor) {
                  e.currentTarget.style.cursor = cursor;
                }
              }}
              onMouseLeave={(e) => {
                mirrorRef.current?.setHoveredToken(null);
                e.currentTarget.style.cursor = "";
              }}
              onScroll={(e) => {
                syncMirrorScroll(e.currentTarget);
              }}
              disabled={isBlocked}
              placeholder={
                isBlocked
                  ? blockedReason
                  : isAgentActive
                    ? "Message the agent while it works…"
                    : newChat
                      ? "Start a new conversation…"
                      : "Ask a follow-up…"
              }
              autoFocus={autoFocus}
              rows={minRows}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.items)
                  .filter((item) => item.kind === "file")
                  .map((item) => item.getAsFile())
                  .filter((file): file is File => file !== null);
                if (files.length > 0) {
                  e.preventDefault();
                  void addFiles(files);
                }
              }}
              onKeyDown={(e) => {
                // An IME commits a composition with Enter, and the browser reports that as an
                // ordinary keydown. Reading it as "send" truncates the message mid-word for every
                // user who types through an IME, so hand the whole keystroke back to the IME: Enter
                // is not the only key it owns -- Escape cancels a composition and the arrows move
                // through candidates.
                if (isImeComposing(e)) return;
                if (slashCommandPicker.open && e.key === "Escape") {
                  e.preventDefault();
                  slashCommandPicker.dismiss();
                  return;
                }
                if (showDictation && e.key === "Escape") {
                  e.preventDefault();
                  dictation.discard();
                  return;
                }
                if (slashCommandPicker.open && e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (slashCommandPicker.selectable && slashCommandPicker.activeChoice) {
                    slashCommandPicker.select(slashCommandPicker.activeChoice);
                  }
                  return;
                }
                if (slashCommandPicker.open && e.key === "Tab" &&
                    slashCommandPicker.selectable && slashCommandPicker.activeChoice) {
                  e.preventDefault();
                  slashCommandPicker.select(slashCommandPicker.activeChoice);
                  return;
                }
                if (slashCommandPicker.open && slashCommandPicker.selectable && slashCommandPicker.choices.length > 0 &&
                    (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  const direction = e.key === "ArrowDown" ? 1 : -1;
                  slashCommandPicker.setIndex((current) =>
                    (current + direction + slashCommandPicker.choices.length) % slashCommandPicker.choices.length);
                  return;
                }
                // Delete a whole capsule or command rather than eating into it.
                if ((e.key === "Backspace" || e.key === "Delete") &&
                    !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey &&
                    e.currentTarget.selectionStart === e.currentTarget.selectionEnd) {
                  const caret = e.currentTarget.selectionStart;
                  const range = currentTokenRanges().find(({start, length}) =>
                    e.key === "Backspace" ? caret === start + length : caret === start);
                  if (range) {
                    e.preventDefault();
                    removeTokenAt(range);
                    return;
                  }
                }
                // Step over a whole capsule or command rather than through its characters.
                if ((e.key === "ArrowLeft" || e.key === "ArrowRight") &&
                    !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey &&
                    e.currentTarget.selectionStart === e.currentTarget.selectionEnd) {
                  const direction = e.key === "ArrowRight" ? 1 : -1;
                  const target = e.currentTarget.selectionStart + direction;
                  const snapped = snapCaretOutOfRanges(
                      target, currentTokenRanges(), direction > 0 ? "right" : "left");
                  if (snapped !== target) {
                    e.preventDefault();
                    moveCaret(snapped);
                    return;
                  }
                }
                // Enter sends message (unless Shift is held)
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (isAgentActive ? canSteer : !isBlocked) submitMessage();
                  return;
                }
                if (activeUrl) {
                  handlePickerKeyDown(
                    e,
                    activeUrl.text,
                    activeUrl.start,
                    overlayIndex,
                    navigateOverlay,
                    overlayItemsRef,
                    overlayActivateRef,
                  );
                }
              }}
              ref={(el) => {
                composerTextareaRef.current = el;
                // Initial auto-resize on mount
                if (el) {
                  resizeTextarea(el);
                  syncMirrorScroll(el);
                }
              }}
              className={`relative z-[1] w-full resize-none border-none bg-transparent p-0 text-[16px] leading-[22px] outline-none placeholder:text-kumo-inactive disabled:cursor-not-allowed sm:text-[14px] ${composerTextareaClass}`}
            />
          </div>
        </div>
        {/* Below the draft, where its words will go when they are added. */}
        {showDictation && (
          <ComposerDictationStrip
            textId={dictatedTextId}
            words={dictation.words}
            disabled={isBlocked || isSending}
            onAdd={() => {
              addDictation();
              returnToDraft();
            }}
            onDiscard={() => {
              dictation.discard();
              // The strip, and the button that had focus, are gone.
              composerTextareaRef.current?.focus();
            }}
          />
        )}

        {/* Footer row: add, voice typing, and options left; project, mode, model and send right. In the
            narrowest pane the right side, which the model name gives way to first, cannot fit
            beside the left with both Stop and Send showing, so it wraps to a line of its own. */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 pb-1.5">
          <div className="flex shrink-0 items-center gap-1.5">
            <ComposerAddMenu
              anchorRef={promptCardRef}
              catalogVersion={catalogVersion}
              disabled={isBlocked}
              getOverseer={getOverseer}
              chatExists={!newChat}
              skillSelected={selectedSlashCommand !== null}
              onOpen={rememberAddMenuCaret}
              onUpload={() => attachmentInputRef.current?.click()}
              onAddConnection={handleAttachOpen}
              onSelectSkill={selectSkillFromAddMenu}
            />
            {dictation.supported && (
              <ComposerDictationButton
                status={dictation.status}
                disabled={isBlocked || isSending}
                onToggle={() => {
                  if (dictation.status === "listening") dictation.finish();
                  else if (dictation.status === "finishing") {
                    addDictation();
                    returnToDraft();
                  } else if (dictation.status === "idle") void dictation.start();
                  else dictation.pause();
                }}
                onCancel={dictation.discard}
              />
            )}
            {(canChooseFormat || onToggleThinkingTraces) && <DropdownMenu>
              <DropdownMenu.Trigger
                render={
                  <button
                    type="button"
                    className="group flex h-10 w-10 flex-shrink-0 cursor-pointer items-center justify-center rounded-lg text-kumo-inactive transition-[background-color,color,transform] duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-subtle focus-visible:bg-kumo-tint focus-visible:text-kumo-subtle focus-visible:outline-none active:scale-[0.96] data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-subtle sm:h-8 sm:w-8"
                    aria-label="More chat options"
                  >
                    <DotsThree size={18} weight="bold" />
                  </button>
                }
              />
              <DropdownMenu.Content collisionPadding={16} className="themed-floating-shadow-lg !z-[1100] !min-w-[170px] rounded-2xl border border-kumo-line/70 bg-kumo-base p-1">
                {/* The deployment's standard formats. Picking one drops its name into the message at
                    the caret; the agent is told what to build from it. */}
                {canChooseFormat && (
                  <ComposerFormatMenuItems
                    onSelect={(format) => void chooseFormat(format)}
                    showTrailingSeparator={onToggleThinkingTraces !== undefined}
                  />
                )}
                {onToggleThinkingTraces && (
                  <DropdownMenu.Item
                    onClick={onToggleThinkingTraces}
                    className="!h-auto rounded-xl !px-2 !py-1.5 text-[12px] leading-4 font-normal tracking-[-0.15px] text-kumo-subtle transition-colors data-highlighted:bg-kumo-tint/70 data-highlighted:text-kumo-default"
                  >
                    <span className="inline-flex h-4 w-4 items-center justify-center text-kumo-inactive">
                      <Brain size={14} />
                    </span>
                    <span className="flex-1">
                      {showThinkingTraces ? "Hide thinking" : "Show thinking"}
                    </span>
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.Content>
            </DropdownMenu>}
          </div>

          {/* Right actions */}
          <div className="ml-auto flex min-w-0 flex-1 basis-[13rem] items-center justify-end gap-1.5">
              {project && <ComposerProjectPicker {...project} />}
              {mode && <ComposerModeSelector {...mode} />}
              <ComposerModelSelector
                models={models}
                selectedModel={selectedModel}
                loading={modelsLoading}
                onModelChange={onModelChange}
              />
              {isAgentActive && onStop && (
                // A steer still being sent can't be handed back to the draft yet.
                <WorkshopIconButton
                  onClick={handleStop}
                  disabled={isSending || isStopping}
                  tone={canSteer ? "ghost" : "primary"}
                  className="!h-10 !w-10 sm:!h-8 sm:!w-8"
                  aria-label="Stop agent"
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                  >
                    <rect x="5" y="5" width="14" height="14" rx="2" />
                  </svg>
                </WorkshopIconButton>
              )}
              {(!isAgentActive || !onStop || canSteer) && (
                <WorkshopIconButton
                  onClick={submitMessage}
                  disabled={!canSend && !canSteer}
                  tone="primary"
                  className="!h-10 !w-10 disabled:cursor-not-allowed disabled:opacity-30 sm:!h-8 sm:!w-8"
                  aria-label="Send message"
                >
                  {/* Arrow-up icon */}
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                  >
                    <line x1="12" y1="19" x2="12" y2="5" />
                    <polyline points="5 12 12 5 19 12" />
                  </svg>
                </WorkshopIconButton>
              )}
          </div>
        </div>
      </div>

      <GatekeeperModal
        open={attachModalOpen}
        onClose={closeAttachModal}
        getOverseer={getOverseer}
        overseer={overseer}
        onCreated={attachCreated}
        initialVendorId={attachModalPrefill?.resolution.vendorId}
        initialResourceUrl={attachModalPrefill?.url}
        initialResourceTypeId={attachModalPrefill?.resolution.resourceTypeId}
        initialResourceUrlPattern={attachModalPrefill?.resolution.resourceUrlPattern}
        initialAccountId={attachModalPrefill?.resolution.accountId}
        ownsWorkspace={ownsWorkspace}
      />
    </div>
  );
};
