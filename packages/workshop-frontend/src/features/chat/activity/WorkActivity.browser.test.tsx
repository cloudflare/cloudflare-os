import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { AiToolCall } from "@gadgets/workshop-shared/api";
import { FileIcon, TerminalIcon } from "@phosphor-icons/react";
import { ThemeProvider } from "../../../ThemeContext";
import {
  makeThoughtActivityItem,
  stepKeyForCall,
  summarizeWorkItems,
  type WorkActivityItem,
} from "./activityModel";
import { ThinkingDisclosure } from "./ThinkingDisclosure";
import { TurnRollupRow } from "./TurnRollupRow";
import { WorkPhaseRow } from "./WorkPhaseRow";
import "../../../styles.css";

const renderMarkdown = (text: string) => <p className="whitespace-pre-wrap">{text}</p>;
const renderIcon = (toolName: AiToolCall["toolName"] | null | undefined) =>
  toolName === "executeCode"
    ? <TerminalIcon size={15} className="text-kumo-inactive" />
    : <FileIcon size={15} className="text-kumo-inactive" />;
const renderToolDetails = (call: AiToolCall) => (
  <pre className="overflow-auto font-mono text-[12px] text-kumo-subtle">
    {call.toolName === "executeCode" ? call.input.code : JSON.stringify(call.input)}
  </pre>
);
const renderObservationDetails = () => <div>Observation</div>;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
  document.documentElement.classList.remove("dark");
  document.documentElement.removeAttribute("data-mode");
});

async function mount(node: React.ReactNode, widthPx = 860) {
  host = document.createElement("div");
  host.style.width = `${widthPx}px`;
  host.style.padding = "24px";
  host.className = "bg-kumo-canvas text-kumo-default";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ThemeProvider>{node}</ThemeProvider>);
  });
  return host;
}

describe("WorkActivity browser layout and keyboard behavior", () => {
  it("toggles collapsed disclosures with keyboard and prevents horizontal overflow on narrow mobile widths", async () => {
    await page.viewport(390, 844);

    const items: WorkActivityItem[] = [
      {
        kind: "call",
        key: stepKeyForCall("c1"),
        call: {
          toolCallId: "c1",
          toolName: "executeCode",
          input: {
            code: "// Fetch open pull requests and check team review rules for cloudflare-os\nexport default async function() { return []; }",
          },
          output: "[]",
        },
      },
      makeThoughtActivityItem(1, 2, "**Comparing against review guidelines**\nChecking every kernel constraint."),
      {
        kind: "call",
        key: stepKeyForCall("c2"),
        call: {
          toolCallId: "c2",
          toolName: "editFile",
          input: {
            filename: "packages/workshop-frontend/src/features/chat/activity/WorkDisclosure.tsx",
            textToReplace: "a",
            replacement: "b",
          },
        },
      },
    ];
    const summary = summarizeWorkItems(items);

    function MobileHarness() {
      const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
      const toggle = (key: string) =>
        setExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      return (
        <div className="space-y-2">
          <ThinkingDisclosure
            reasoning={"**Planning chat disclosure layout**\nKeep rows quiet and scannable."}
            open={expanded.has("thought-1")}
            onToggle={() => toggle("thought-1")}
            renderMarkdown={renderMarkdown}
          />
          <WorkPhaseRow
            items={items}
            summary={summary}
            open={expanded.has(summary.phaseKey)}
            expandedKeys={expanded}
            onToggle={toggle}
            showThinkingTraces
            iconOfCall={renderIcon}
            renderToolDetails={renderToolDetails}
            renderObservationDetails={renderObservationDetails}
            renderMarkdown={renderMarkdown}
          />
          <TurnRollupRow
            title="Updated 5 files, fetched open pull requests"
            totalWorkCount={9}
            failedCount={0}
            open={expanded.has("rollup-1")}
            onToggle={() => toggle("rollup-1")}
          >
            <div>Earlier work steps</div>
          </TurnRollupRow>
        </div>
      );
    }

    const container = await mount(<MobileHarness />, 360);
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);

    const phaseButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      /Updated WorkDisclosure\.tsx/i.test(btn.textContent ?? ""),
    );
    expect(phaseButton).toBeDefined();
    phaseButton!.focus();
    await userEvent.keyboard("{Enter}");
    expect(phaseButton!.getAttribute("aria-expanded")).toBe("true");
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);
  });

  it("pins live streaming viewport to the bottom unless the reader scrolls up", async () => {
    await page.viewport(1024, 768);

    const longReasoning = Array.from(
      { length: 24 },
      (_, idx) => `Line ${idx + 1}: checking activity row layout and truncation behavior.`,
    ).join("\n");

    const container = await mount(
      <ThinkingDisclosure
        reasoning={`**Checking live scroll**\n${longReasoning}`}
        live
        open={false}
        onToggle={() => {}}
        renderMarkdown={renderMarkdown}
      />,
      720,
    );

    const viewport = container.querySelector<HTMLDivElement>(".activity-live-viewport");
    expect(viewport).not.toBeNull();
    expect(viewport!.scrollHeight).toBeGreaterThan(viewport!.clientHeight);
    expect(viewport!.scrollHeight - viewport!.scrollTop - viewport!.clientHeight).toBeLessThan(16);

    // Reader scrolls up -> viewport stays unpinned when new tokens arrive.
    viewport!.scrollTop = 0;
    viewport!.dispatchEvent(new Event("scroll"));

    await act(async () => {
      root!.render(
        <ThemeProvider>
          <ThinkingDisclosure
            reasoning={`**Checking live scroll**\n${longReasoning}\nLine 25: new token arrived.`}
            live
            open={false}
            onToggle={() => {}}
            renderMarkdown={renderMarkdown}
          />
        </ThemeProvider>,
      );
    });

    expect(viewport!.scrollTop).toBe(0);
  });
});
