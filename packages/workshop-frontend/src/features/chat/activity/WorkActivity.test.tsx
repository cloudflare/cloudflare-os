// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiToolCall, ChatActivitySpan, Overseer } from "@gadgets/workshop-shared/api";
import type { RpcStub } from "capnweb";
import {
  makeThoughtActivityItem,
  stepKeyForCall,
  summarizeWorkItems,
  type WorkActivityItem,
} from "./activityModel";
import { ThinkingDisclosure } from "./ThinkingDisclosure";
import { TurnRollupRow } from "./TurnRollupRow";
import { WorkPhaseRow } from "./WorkPhaseRow";
import { useActivityTitles } from "./useActivityTitles";

const makeCall = (id: string, code: string): AiToolCall => ({
  toolCallId: id,
  toolName: "executeCode",
  input: { code },
  output: "ok",
});

const renderParagraph = (text: string) => <p>{text}</p>;
const renderEmptyIcon = () => <span />;
const renderToolPre = (call: AiToolCall) => <pre>{call.toolCallId}</pre>;
const renderEmptyObs = () => <div />;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactNode) {
  if (!host) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => {
    root!.render(node);
  });
  return host;
}

function findButtonByText(container: HTMLElement, pattern: RegExp): HTMLButtonElement | null {
  for (const button of Array.from(container.querySelectorAll("button"))) {
    if (pattern.test(button.textContent ?? "")) return button;
  }
  return null;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
});

describe("ThinkingDisclosure", () => {
  it("renders collapsed by default with extracted heading and expands on click", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <ThinkingDisclosure
          reasoning={"**Inspecting review rules**\nChecking REVIEW.md details."}
          open={open}
          onToggle={() => setOpen((v) => !v)}
          renderMarkdown={renderParagraph}
        />
      );
    }

    const container = mount(<Harness />);
    const button = findButtonByText(container, /Thought · Inspecting review rules/i);
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("Checking REVIEW.md details.");

    act(() => {
      button?.click();
    });
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Checking REVIEW.md details.");
  });

  it("shows live preview while streaming", () => {
    const container = mount(
      <ThinkingDisclosure
        reasoning={"**Step one**\nDrafting plan..."}
        live
        open={false}
        onToggle={() => {}}
        renderMarkdown={(text) => <p>{text}</p>}
      />,
    );

    expect(findButtonByText(container, /^Thinking…$/)).not.toBeNull();
    expect(container.textContent).toContain("Drafting plan...");
  });
});

describe("WorkPhaseRow", () => {
  it("keeps undo footer outside collapsed body and respects showThinkingTraces for nested thoughts", () => {
    const items: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("c1"), call: makeCall("c1", "// Fetch open PRs\nexport default async () => {}") },
      makeThoughtActivityItem(1, 2, "**Checking comments**\nInspecting feedback."),
      {
        kind: "call",
        key: stepKeyForCall("c2"),
        call: {
          toolCallId: "c2",
          toolName: "editFile",
          input: { filename: "src/app.tsx", textToReplace: "a", replacement: "b" },
        },
      },
    ];
    const summary = summarizeWorkItems(items);

    function Harness({ showThinking }: { showThinking: boolean }) {
      const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
      const toggle = (key: string) =>
        setExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      return (
        <WorkPhaseRow
          items={items}
          summary={summary}
          open={expanded.has(summary.phaseKey)}
          expandedKeys={expanded}
          onToggle={toggle}
          showThinkingTraces={showThinking}
          iconOfCall={renderEmptyIcon}
          renderToolDetails={renderToolPre}
          renderObservationDetails={renderEmptyObs}
          renderMarkdown={renderParagraph}
          footer={<button type="button">Discard changes</button>}
        />
      );
    }

    const container = mount(<Harness showThinking={false} />);
    expect(findButtonByText(container, /^Discard changes$/)).not.toBeNull();

    const header = findButtonByText(container, /Updated app\.tsx, fetch open PRs/i);
    expect(header).not.toBeNull();
    act(() => {
      header?.click();
    });

    expect(findButtonByText(container, /Fetch open PRs/i)).not.toBeNull();
    expect(findButtonByText(container, /Thought · Checking comments/i)).toBeNull();

    mount(<Harness showThinking={true} />);
    expect(findButtonByText(container, /Thought · Checking comments/i)).not.toBeNull();
  });

  it("retains nested thoughts even when only one non-thought work item remains after creation filtering", () => {
    const items: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("r1"), call: { toolCallId: "r1", toolName: "readFile", input: { filename: "src/a.ts" } } },
      makeThoughtActivityItem(1, 2, "**Designing the gadget**\nBuilding the new card."),
    ];
    const summary = summarizeWorkItems(items);

    const container = mount(
      <WorkPhaseRow
        items={items}
        summary={summary}
        open
        expandedKeys={new Set()}
        onToggle={() => {}}
        showThinkingTraces
        iconOfCall={renderEmptyIcon}
        renderToolDetails={renderToolPre}
        renderObservationDetails={renderEmptyObs}
        renderMarkdown={renderParagraph}
      />,
    );

    expect(findButtonByText(container, /Read src\/a\.ts/i)).not.toBeNull();
    expect(findButtonByText(container, /Thought · Designing the gadget/i)).not.toBeNull();
  });
});

describe("TurnRollupRow", () => {
  it("renders summary + step count and unfolds children while keeping footer outside", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <TurnRollupRow
          title="Updated 3 files, verified open PRs"
          totalWorkCount={6}
          failedCount={0}
          open={open}
          onToggle={() => setOpen((v) => !v)}
          footer={<button type="button">Undo turn</button>}
        >
          <div>Rolled-up inner content</div>
        </TurnRollupRow>
      );
    }

    const container = mount(<Harness />);
    expect(findButtonByText(container, /^Undo turn$/)).not.toBeNull();
    expect(container.textContent).not.toContain("Rolled-up inner content");

    const trigger = findButtonByText(container, /Updated 3 files, verified open PRs/i);
    expect(trigger).not.toBeNull();
    act(() => {
      trigger?.click();
    });
    expect(container.textContent).toContain("Rolled-up inner content");
  });
});

function installIntersectingObserver() {
  const callbacks: Array<() => void> = [];
  class MockIntersectionObserver {
    private cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      callbacks.push(() => {
        this.cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      });
    }
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [0];
  }
  globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
  return {
    triggerAll: () => {
      const pending = callbacks.splice(0, callbacks.length);
      for (const fire of pending) fire();
    },
  };
}

describe("lazy quick-model activity naming", () => {
  const originalObserver = globalThis.IntersectionObserver;

  afterEach(() => {
    globalThis.IntersectionObserver = originalObserver;
    vi.useRealTimers();
  });


  it("fires onSeen when an unnamed settled phase enters the viewport and swaps in modelTitle", () => {
    const observer = installIntersectingObserver();
    const items: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("c1"), call: makeCall("c1", "// Read schema\nexport default async function() {}") },
      { kind: "call", key: stepKeyForCall("c2"), call: makeCall("c2", "// Run tests\nexport default async function() {}") },
    ];
    const summary = summarizeWorkItems(items);
    const onSeen = vi.fn<() => void>();

    const container = mount(
      <WorkPhaseRow
        items={items}
        summary={summary}
        open={false}
        expandedKeys={new Set()}
        onToggle={() => {}}
        showThinkingTraces={false}
        iconOfCall={renderEmptyIcon}
        renderToolDetails={renderToolPre}
        renderObservationDetails={renderEmptyObs}
        renderMarkdown={renderParagraph}
        seenKey="p:1:2"
        onSeen={onSeen}
      />,
    );

    expect(onSeen).not.toHaveBeenCalled();
    act(() => {
      observer.triggerAll();
    });
    expect(onSeen).toHaveBeenCalledTimes(1);

    // Re-arm when seenKey changes (e.g. regrouped span).
    mount(
      <WorkPhaseRow
        items={items}
        summary={summary}
        open={false}
        expandedKeys={new Set()}
        onToggle={() => {}}
        showThinkingTraces={false}
        iconOfCall={renderEmptyIcon}
        renderToolDetails={renderToolPre}
        renderObservationDetails={renderEmptyObs}
        renderMarkdown={renderParagraph}
        seenKey="p:1:3"
        onSeen={onSeen}
      />,
    );
    act(() => {
      observer.triggerAll();
    });
    expect(onSeen).toHaveBeenCalledTimes(2);

    // Model title overrides deterministic summary and stops observing.
    mount(
      <WorkPhaseRow
        items={items}
        summary={summary}
        open={false}
        expandedKeys={new Set()}
        onToggle={() => {}}
        showThinkingTraces={false}
        iconOfCall={renderEmptyIcon}
        renderToolDetails={renderToolPre}
        renderObservationDetails={renderEmptyObs}
        renderMarkdown={renderParagraph}
        modelTitle="Verified schema and tests"
        seenKey="p:1:3"
        onSeen={onSeen}
      />,
    );
    expect(findButtonByText(container, /Verified schema and tests/i)).not.toBeNull();
    act(() => {
      observer.triggerAll();
    });
    expect(onSeen).toHaveBeenCalledTimes(2);
  });

  it("batches visible spans, waits until idle + history loaded, and retries on RPC replacement", async () => {
    vi.useFakeTimers();
    const nameChatActivity = vi.fn<(chatId: number, spans: ChatActivitySpan[]) => Promise<Record<string, string>>>(async (_chatId, spans) => {
      const out: Record<string, string> = {};
      for (const s of spans) {
        out[`${s.kind === "rollup" ? "r" : "p"}:${s.firstSequence}:${s.lastSequence}`] =
          s.kind === "rollup" ? "Fixed webhook retry bug" : "Checked webhook tests";
      }
      return out;
    });
    const makeOverseer = () => ({ nameChatActivity } as unknown as RpcStub<Overseer>);
    const onTitlesReceived = vi.fn<(chatId: number, titles: Record<string, string>) => void>();
    let markVisible: ((span: ChatActivitySpan) => void) | null = null;

    function Harness({
      overseer,
      isAgentActive,
      hasAuthoritativeMeta,
      historyLoaded,
      titles,
    }: {
      overseer: RpcStub<Overseer>;
      isAgentActive: boolean;
      hasAuthoritativeMeta: boolean;
      historyLoaded: boolean;
      titles?: ReadonlyMap<string, string>;
    }) {
      const { markSpanVisible } = useActivityTitles({
        overseer,
        chatId: 1,
        isAgentActive,
        hasAuthoritativeMeta,
        historyLoaded,
        titlesForChat: titles,
        onTitlesReceived,
      });
      markVisible = markSpanVisible;
      return null;
    }

    const rpc1 = makeOverseer();
    mount(
      <Harness
        overseer={rpc1}
        isAgentActive={true}
        hasAuthoritativeMeta={false}
        historyLoaded={false}
      />,
    );

    act(() => {
      // Growing live phase replaces superseded end sequence under the same anchor.
      markVisible?.({ kind: "phase", firstSequence: 1, lastSequence: 1 });
      markVisible?.({ kind: "phase", firstSequence: 1, lastSequence: 2 });
      markVisible?.({ kind: "rollup", firstSequence: 1, lastSequence: 5 });
      vi.advanceTimersByTime(100);
    });
    expect(nameChatActivity).not.toHaveBeenCalled();

    // Once metadata arrives, history loads, and the turn goes idle, both visible spans batch into 1 RPC.
    mount(
      <Harness
        overseer={rpc1}
        isAgentActive={false}
        hasAuthoritativeMeta={true}
        historyLoaded={true}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });
    expect(nameChatActivity).toHaveBeenCalledTimes(1);
    expect(nameChatActivity).toHaveBeenCalledWith(1, [
      { kind: "phase", firstSequence: 1, lastSequence: 2 },
      { kind: "rollup", firstSequence: 1, lastSequence: 5 },
    ]);
    expect(onTitlesReceived).toHaveBeenCalledWith(1, {
      "p:1:2": "Checked webhook tests",
      "r:1:5": "Fixed webhook retry bug",
    });

    // Cached titles are not re-requested even after RPC replacement; missing ones are.
    const rpc2 = makeOverseer();
    mount(
      <Harness
        overseer={rpc2}
        isAgentActive={false}
        hasAuthoritativeMeta={true}
        historyLoaded={true}
        titles={new Map([["p:1:2", "Checked webhook tests"]])}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });
    expect(nameChatActivity).toHaveBeenCalledTimes(2);
    expect(nameChatActivity).toHaveBeenLastCalledWith(1, [
      { kind: "rollup", firstSequence: 1, lastSequence: 5 },
    ]);
  });

  it("names closed earlier phases and active live work mid-turn while agent is running", async () => {
    vi.useFakeTimers();
    const nameChatActivity = vi.fn<Overseer["nameChatActivity"]>(async (_chatId, spans) => {
      const out: Record<string, string> = {};
      for (const s of spans) {
        if (s.kind === "phase") out[`p:${s.firstSequence}:${s.lastSequence}`] = "Scaffolded phase 1";
        if (s.kind === "live") out[`l:${s.firstSequence}:${s.lastSequence}`] = "Building 2048 board";
      }
      return out;
    });
    const rpc = { nameChatActivity } as unknown as RpcStub<Overseer>;
    const onTitlesReceived = vi.fn<(chatId: number, titles: Record<string, string>) => void>();
    let markVisible: ((span: ChatActivitySpan) => void) | null = null;
    let latestLiveTitle: string | undefined;

    function Harness() {
      const { markSpanVisible, liveActivityTitle } = useActivityTitles({
        overseer: rpc,
        chatId: 1,
        isAgentActive: true,
        hasAuthoritativeMeta: true,
        historyLoaded: true,
        latestCommittedSequence: 4,
        liveWorkSpan: { kind: "live", firstSequence: 4, lastSequence: 4 },
        liveWorkCount: 2,
        titlesForChat: undefined,
        onTitlesReceived,
      });
      markVisible = markSpanVisible;
      latestLiveTitle = liveActivityTitle;
      return null;
    }

    mount(<Harness />);
    await act(async () => {
      // Phase 1..2 is already closed (before seq 4), while phase 4..4 is still open.
      markVisible?.({ kind: "phase", firstSequence: 1, lastSequence: 2 });
      markVisible?.({ kind: "phase", firstSequence: 4, lastSequence: 4 });
      vi.advanceTimersByTime(450);
      await Promise.resolve();
    });
    expect(onTitlesReceived).toHaveBeenCalledWith(1, { "p:1:2": "Scaffolded phase 1" });
    expect(latestLiveTitle).toBe("Building 2048 board");
  });
});
