import { useCallback, useEffect, useRef } from "react";
import type { ChatActivitySpan, Overseer } from "@gadgets/workshop-shared/api";
import { activityTitleKey } from "@gadgets/workshop-shared/chat-activity";
import type { RpcStub } from "capnweb";

const BATCH_WINDOW_MS = 50;
const MAX_SPANS_PER_BATCH = 16;

export type UseActivityTitlesOptions = {
  overseer: RpcStub<Overseer>;
  chatId: number | null;
  isAgentActive: boolean;
  hasAuthoritativeMeta: boolean;
  historyLoaded: boolean;
  titlesForChat: ReadonlyMap<string, string> | undefined;
  onTitlesReceived: (chatId: number, titles: Record<string, string>) => void;
};

/**
 * Coordinates lazy, on-view quick-model naming for settled work phases and turn rollups.
 *
 * Visibility is tracked independently from eligibility so rows scrolled into view before metadata
 * arrives or while an agent turn is still active automatically queue once the chat becomes idle,
 * history has loaded, or a replacement RPC session connects.
 */
export function useActivityTitles({
  overseer,
  chatId,
  isAgentActive,
  hasAuthoritativeMeta,
  historyLoaded,
  titlesForChat,
  onTitlesReceived,
}: UseActivityTitlesOptions): {
  markSpanVisible: (span: ChatActivitySpan) => void;
} {
  // Spans observed on screen in the currently selected chat, keyed by activityTitleKey(span).
  const visibleSpansRef = useRef<Map<string, ChatActivitySpan>>(new Map());
  // `${chatId}:${key}` already requested in an idle, authoritative state during this RPC session.
  const askedKeysRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastChatIdRef = useRef<number | null>(chatId);

  if (lastChatIdRef.current !== chatId) {
    lastChatIdRef.current = chatId;
    visibleSpansRef.current.clear();
  }

  const stateRef = useRef({
    overseer,
    chatId,
    isAgentActive,
    hasAuthoritativeMeta,
    historyLoaded,
    titlesForChat,
    onTitlesReceived,
  });
  stateRef.current = {
    overseer,
    chatId,
    isAgentActive,
    hasAuthoritativeMeta,
    historyLoaded,
    titlesForChat,
    onTitlesReceived,
  };

  const flushNow = useCallback(() => {
    timerRef.current = null;
    const {
      overseer: rpc,
      chatId: activeChatId,
      isAgentActive: active,
      hasAuthoritativeMeta: metaReady,
      historyLoaded: loaded,
      titlesForChat: cached,
      onTitlesReceived: onReceived,
    } = stateRef.current;

    if (activeChatId === null || active || !metaReady || !loaded) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof rpc.nameChatActivity !== "function") return;

    const batch: ChatActivitySpan[] = [];
    for (const span of visibleSpansRef.current.values()) {
      const key = activityTitleKey(span);
      if (cached?.has(key)) continue;
      const askedId = `${activeChatId}:${key}`;
      if (askedKeysRef.current.has(askedId)) continue;
      askedKeysRef.current.add(askedId);
      batch.push(span);
      if (batch.length >= MAX_SPANS_PER_BATCH) break;
    }

    if (batch.length === 0) return;

    // Keep attempted keys in askedKeysRef for this connection even on rejection so a failing
    // batch cannot loop; replacing the RPC stub on reconnect clears askedKeysRef.
    void rpc.nameChatActivity(activeChatId, batch).then(
      (titles) => {
        if (titles && Object.keys(titles).length > 0) {
          onReceived(activeChatId, titles);
        }
      },
      () => {},
    );

    // If more visible spans remained beyond one batch, schedule another pass.
    if (batch.length === MAX_SPANS_PER_BATCH) {
      timerRef.current = setTimeout(flushNow, BATCH_WINDOW_MS);
    }
  }, []);

  const scheduleFlush = useCallback(() => {
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(flushNow, BATCH_WINDOW_MS);
  }, [flushNow]);

  // Clear asked keys when the RPC session is replaced so reconnects can fetch titles missed offline.
  useEffect(() => {
    askedKeysRef.current.clear();
    scheduleFlush();
  }, [overseer, scheduleFlush]);

  // Re-evaluate visible spans whenever eligibility transitions (chat switch, idle, history load).
  useEffect(() => {
    if (chatId !== null && !isAgentActive && hasAuthoritativeMeta && historyLoaded) {
      scheduleFlush();
    }
  }, [chatId, isAgentActive, hasAuthoritativeMeta, historyLoaded, scheduleFlush]);

  // Re-evaluate when a background tab returns to the foreground.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") scheduleFlush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [scheduleFlush]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const markSpanVisible = useCallback(
    (span: ChatActivitySpan) => {
      // Key by anchor (kind + firstSequence) so a growing live phase replaces superseded end
      // sequences instead of sending stale sub-spans once idle.
      const anchor = `${span.kind}:${span.firstSequence}`;
      const existing = visibleSpansRef.current.get(anchor);
      if (existing && existing.lastSequence === span.lastSequence) return;
      visibleSpansRef.current.set(anchor, span);
      scheduleFlush();
    },
    [scheduleFlush],
  );

  return { markSpanVisible };
}
