// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { AiToolCall } from "@gadgets/workshop-shared/api";
import {
  makeThoughtActivityItem,
  stepKeyForCall,
  summarizeWorkItems,
  type WorkActivityItem,
} from "./activityModel";
import { ThinkingDisclosure } from "./ThinkingDisclosure";
import { TurnRollupRow } from "./TurnRollupRow";
import { WorkPhaseRow } from "./WorkPhaseRow";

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

    expect(findButtonByText(container, /Thinking · Step one…/i)).not.toBeNull();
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
