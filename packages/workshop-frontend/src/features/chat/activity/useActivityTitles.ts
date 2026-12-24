import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatActivitySpan, Overseer } from "@gadgets/workshop-shared/api";
import { activityTitleKey } from "@gadgets/workshop-shared/chat-activity";
import type { RpcStub } from "capnweb";

const BATCH_WINDOW_MS = 50;
const LIVE_DEBOUNCE_MS = 350;
const LIVE_REFRESH_MIN_MS = 3500;
const MAX_SPANS_PER_BATCH = 16;

export type UseActivityTitlesOptions = {
  overseer: RpcStub<Overseer>;
  chatId: number | null;
  isAgentActive: boolean;
  hasAuthoritativeMeta: boolean;
  historyLoaded: boolean;
  latestCommittedSequence?: number;
  liveWorkSpan?: ChatActivitySpan;
  liveWorkCount?: number;
  titlesForChat: ReadonlyMap<string, string> | undefined;
  onTitlesReceived: (chatId: number, titles: Record<string, string>) => void;
};

/**
 * Coordinates lazy, on-view quick-model naming for closed work phases and turn rollups, plus
 * throttled ephemeral `"live"` status titles as committed tool calls accumulate mid-turn.
 */
export function useActivityTitles({
  overseer,
  chatId,
  isAgentActive,
  hasAuthoritativeMeta,
  historyLoaded,
  latestCommittedSequence,
  liveWorkSpan,
  liveWorkCount = 0,
  titlesForChat,
  onTitlesReceived,
}: UseActivityTitlesOptions): {
  markSpanVisible: (span: ChatActivitySpan) => void;
  liveActivityTitle: string | undefined;
} {
  // Spans observed on screen in the currently selected chat, keyed by anchor (kind:firstSequence).
  const visibleSpansRef = useRef<Map<string, ChatActivitySpan>>(new Map());
  // `${chatId}:${key}` already requested during this RPC session.
  const askedKeysRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastChatIdRef = useRef<number | null>(chatId);
  const [liveActivity, setLiveActivity] = useState<{
    chatId: number;
    first: number;
    title: string;
  } | null>(null);
  const liveNamedRef = useRef<{
    chatId: number;
    first: number;
    last: number;
    count: number;
    at: number;
  } | null>(null);
  const liveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveInFlightRef = useRef(false);

  if (lastChatIdRef.current !== chatId) {
    lastChatIdRef.current = chatId;
    visibleSpansRef.current.clear();
    liveNamedRef.current = null;
  }

  const stateRef = useRef({
    overseer,
    chatId,
    isAgentActive,
    hasAuthoritativeMeta,
    historyLoaded,
    latestCommittedSequence,
    liveWorkSpan,
    liveWorkCount,
    titlesForChat,
    onTitlesReceived,
  });
  stateRef.current = {
    overseer,
    chatId,
    isAgentActive,
    hasAuthoritativeMeta,
    historyLoaded,
    latestCommittedSequence,
    liveWorkSpan,
    liveWorkCount,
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
      latestCommittedSequence: latestSeq,
      titlesForChat: cached,
      onTitlesReceived: deliver,
    } = stateRef.current;
    if (activeChatId === null || !metaReady || !loaded) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof rpc.nameChatActivity !== "function") return;

    const batch: ChatActivitySpan[] = [];
    for (const span of visibleSpansRef.current.values()) {
      // While active, only already-closed earlier phases (before the latest committed message) are eligible.
      if (active && !(span.kind === "phase" && latestSeq !== undefined && span.lastSequence < latestSeq)) {
        continue;
      }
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
    void Promise.resolve(rpc.nameChatActivity(activeChatId, batch)).then(
      (titles) => {
        if (titles && Object.keys(titles).length > 0) {
          deliver(activeChatId, titles);
        }
      },
      () => {},
    ).finally(() => {
      if (batch.length === MAX_SPANS_PER_BATCH && stateRef.current.chatId === activeChatId && timerRef.current === null) {
        timerRef.current = setTimeout(flushNow, BATCH_WINDOW_MS);
      }
    });
  }, []);

  const scheduleFlush = useCallback(() => {
    const { chatId: activeChatId, hasAuthoritativeMeta: metaReady, historyLoaded: loaded } = stateRef.current;
    if (activeChatId === null || !metaReady || !loaded) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(flushNow, BATCH_WINDOW_MS);
  }, [flushNow]);

  // Clear asked keys when the RPC session is replaced so reconnects can fetch titles missed offline.
  useEffect(() => {
    askedKeysRef.current.clear();
    liveNamedRef.current = null;
    scheduleFlush();
  }, [overseer, scheduleFlush]);

  // Re-evaluate visible spans whenever eligibility transitions (chat switch, idle, history load,
  // or new messages closing an earlier phase mid-turn).
  useEffect(() => {
    scheduleFlush();
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [chatId, isAgentActive, hasAuthoritativeMeta, historyLoaded, latestCommittedSequence, scheduleFlush]);

  // Request ephemeral live titles as committed tool calls accumulate during an active turn.
  // Extracted into a callback so finishing an earlier chat's in-flight RPC immediately schedules
  // live naming for the newly selected active chat.
  const scheduleLiveNaming = useCallback(() => {
    const {
      chatId: activeChatId,
      isAgentActive: active,
      hasAuthoritativeMeta: metaReady,
      historyLoaded: loaded,
      liveWorkSpan: currentSpan,
      liveWorkCount: currentCount,
      overseer: rpc,
    } = stateRef.current;
    if (
      activeChatId === null ||
      !active ||
      !metaReady ||
      !loaded ||
      !currentSpan ||
      currentCount <= 0
    ) {
      if (liveTimerRef.current !== null) {
        clearTimeout(liveTimerRef.current);
        liveTimerRef.current = null;
      }
      liveNamedRef.current = null;
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof rpc.nameChatActivity !== "function") return;

    const prev = liveNamedRef.current;
    if (prev && (prev.chatId !== activeChatId || prev.first !== currentSpan.firstSequence)) {
      liveNamedRef.current = null;
    }
    const cur = liveNamedRef.current;
    const now = Date.now();
    const shouldAsk =
      !cur ||
      (currentCount - cur.count >= 2 && now - cur.at >= LIVE_REFRESH_MIN_MS) ||
      currentCount - cur.count >= 4;
    if (!shouldAsk || liveInFlightRef.current || liveTimerRef.current !== null) return;

    const targetChatId = activeChatId;
    const targetFirst = currentSpan.firstSequence;
    liveTimerRef.current = setTimeout(() => {
      liveTimerRef.current = null;
      const latest = stateRef.current;
      if (
        latest.chatId !== targetChatId ||
        !latest.isAgentActive ||
        !latest.hasAuthoritativeMeta ||
        !latest.historyLoaded ||
        !latest.liveWorkSpan ||
        latest.liveWorkSpan.firstSequence !== targetFirst ||
        latest.liveWorkCount <= 0 ||
        typeof latest.overseer.nameChatActivity !== "function"
      ) {
        return;
      }
      const span = latest.liveWorkSpan;
      liveInFlightRef.current = true;
      liveNamedRef.current = {
        chatId: targetChatId,
        first: span.firstSequence,
        last: span.lastSequence,
        count: latest.liveWorkCount,
        at: Date.now(),
      };
      const key = activityTitleKey(span);
      void Promise.resolve(latest.overseer.nameChatActivity(targetChatId, [span])).then(
        (titles) => {
          const after = stateRef.current;
          if (
            after.chatId !== targetChatId ||
            !after.isAgentActive ||
            after.liveWorkSpan?.firstSequence !== span.firstSequence
          ) {
            return;
          }
          const title = titles?.[key];
          if (title) setLiveActivity({ chatId: targetChatId, first: span.firstSequence, title });
        },
        () => {},
      ).finally(() => {
        liveInFlightRef.current = false;
        scheduleLiveNaming();
      });
    }, LIVE_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    scheduleLiveNaming();
  }, [chatId, isAgentActive, hasAuthoritativeMeta, historyLoaded, liveWorkSpan, liveWorkCount, overseer, scheduleLiveNaming]);

  // Re-evaluate when a background tab returns to the foreground.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisible = () => {
      if (document.visibilityState !== "hidden") {
        scheduleFlush();
        scheduleLiveNaming();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (liveTimerRef.current !== null) {
        clearTimeout(liveTimerRef.current);
        liveTimerRef.current = null;
      }
    };
  }, [scheduleFlush, scheduleLiveNaming]);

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

  const liveActivityTitle =
    isAgentActive &&
    chatId !== null &&
    liveWorkSpan &&
    liveActivity &&
    liveActivity.chatId === chatId &&
    liveActivity.first === liveWorkSpan.firstSequence
      ? liveActivity.title
      : undefined;

  return { markSpanVisible, liveActivityTitle };
}
