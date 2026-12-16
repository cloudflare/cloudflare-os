// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestRoot } from "../../../action-test-harness";
import {
  rowItemFromChildMetadata,
  rowItemFromWaitOutcome,
  SpawnedAgentsCard,
} from "./SpawnedAgentsCard";

const testRoot = makeTestRoot();
afterEach(() => {
  testRoot.cleanup();
  vi.restoreAllMocks();
});

describe("SpawnedAgentsCard", () => {
  it("renders agent outcomes with status badges and invokes onOpenAgent on click", async () => {
    const onOpenAgent = vi.fn<(chatId: number) => void>();

    await testRoot.render(
      <SpawnedAgentsCard
        heading="Spawned agents"
        agents={[
          rowItemFromWaitOutcome({
            chatId: 12,
            title: "Gateway",
            outcome: { status: "idle", lastReply: "Sent corr-9b4e to Billing." },
          }),
          rowItemFromWaitOutcome({
            chatId: 13,
            title: "Ledger",
            outcome: { status: "awaiting_decision", kind: "webFetch" },
          }),
        ]}
        onOpenAgent={onOpenAgent}
      />,
    );

    const container = document.body;
    expect(container.textContent).toContain("Gateway");
    expect(container.textContent).toContain("Done");
    expect(container.textContent).toContain("Sent corr-9b4e to Billing.");
    expect(container.textContent).toContain("Ledger");
    expect(container.textContent).toContain("Needs approval");

    const buttons = [...container.querySelectorAll("button")];
    expect(buttons).toHaveLength(2);
    act(() => {
      buttons[0]!.click();
    });
    expect(onOpenAgent).toHaveBeenCalledWith(12);
  });

  it("maps live child chat metadata statuses accurately", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    expect(
      rowItemFromChildMetadata({
        id: 20,
        title: "Billing",
        started: now,
        lastActive: now,
        mode: "review",
        parentChatId: 1,
        activeAgent: { type: "agent", id: "m1", name: "Model" },
      }),
    ).toMatchObject({ chatId: 20, title: "Billing", status: "running" });

    expect(
      rowItemFromChildMetadata({
        id: 21,
        title: "Reviewer",
        started: now,
        lastActive: now,
        mode: "review",
        parentChatId: 1,
        awaitingDecision: true,
        pendingActions: 2,
      }),
    ).toMatchObject({
      chatId: 21,
      title: "Reviewer",
      status: "awaiting_decision",
      detail: "2 pending approvals",
    });

    expect(
      rowItemFromChildMetadata({
        id: 22,
        title: "Settled Lane",
        started: now,
        lastActive: now,
        mode: "review",
        parentChatId: 1,
      }),
    ).toMatchObject({
      chatId: 22,
      title: "Settled Lane",
      status: "settled_meta",
    });
  });
});
