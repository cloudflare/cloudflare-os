/* eslint-disable react/react-in-jsx-scope */

// The composer's layout in Chromium, which only a real layout engine measures: a one-line box whose
// buttons stay on the prompt's last line, and the line under it, all inside the narrowest chat pane.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcStub } from "capnweb";
import { Toasty, TooltipProvider } from "@cloudflare/kumo";
import type { Overseer } from "@gadgets/workshop-shared/api";
import "../../../styles.css";

vi.mock("../../../AuthContext", () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: {} }),
}));
vi.mock("../../../useVendorBranding", () => ({
  useVendorBranding: () => new Map(),
}));

import { ChatComposer } from "./ChatComposer";

// Voice typing adds the microphone to the prompt's line, so the test has it offered.
class TestSpeechRecognition extends EventTarget {
  start() {}
  stop() {}
  abort() {}
}

describe("the composer's layout", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
  });

  const setText = (textarea: HTMLTextAreaElement, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // 280px is the narrowest chat pane GadgetEditor supports. A steer while the agent runs shows
  // both Stop and Send, the widest the prompt's line gets, and the usage the widest line under it.
  it("keeps every control inside the composer in the narrowest pane, the mode named", async () => {
    vi.stubGlobal("webkitSpeechRecognition", TestSpeechRecognition);
    container = document.body.appendChild(document.createElement("div"));
    container.style.width = "280px";
    root = createRoot(container);
    await act(async () => root!.render(
      <TooltipProvider><Toasty><ChatComposer
        createCapsuleGatekeeper={async () => null}
        getOverseer={() => ({} as RpcStub<Overseer>)}
        onSend={() => {}}
        isAgentActive
        onStop={async () => {}}
        models={[{ type: "agent", id: "claude-opus-5-5", name: "Claude Opus 5.5" }]}
        selectedModel={{ id: "claude-opus-5-5" }}
        onModelChange={() => {}}
        mode={{ mode: "review", restricted: false, onModeChange: () => {} }}
        onToggleThinkingTraces={() => {}}
        usage={{ totalTokens: 1234567, totalCost: 12.3456 }}
      /></Toasty></TooltipProvider>,
    ));
    await setText(container.querySelector("textarea")!, "Also add a map");

    const box = container.getBoundingClientRect();
    const send = container.querySelector<HTMLElement>('button[aria-label="Send message"]')!;
    const stop = container.querySelector<HTMLElement>('button[aria-label="Stop agent"]')!;
    const mode = container.querySelector<HTMLElement>('button[aria-label="Mode: Review"]')!;
    const usage = Array.from(container.querySelectorAll<HTMLElement>("span"))
      .find((span) => span.textContent === "1,234,567 tokens")!;
    for (const control of [send, stop, mode, usage, ...container.querySelectorAll<HTMLElement>("button")]) {
      const rect = control.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(rect.right).toBeLessThanOrEqual(box.right + 0.5);
    }
    // The name is shown whole, not cut short.
    const label = mode.querySelector("span")!;
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(label.textContent).toBe("Review");
  });

  it("is one line tall when empty, and keeps its buttons on the prompt's last line", async () => {
    vi.stubGlobal("webkitSpeechRecognition", TestSpeechRecognition);
    container = document.body.appendChild(document.createElement("div"));
    container.style.width = "600px";
    root = createRoot(container);
    await act(async () => root!.render(
      <TooltipProvider><Toasty><ChatComposer
        createCapsuleGatekeeper={async () => null}
        getOverseer={() => ({} as RpcStub<Overseer>)}
        onSend={() => {}}
        isAgentActive={false}
        models={[]}
        selectedModel={null}
        onModelChange={() => {}}
      /></Toasty></TooltipProvider>,
    ));
    const textarea = container.querySelector("textarea")!;
    const card = textarea.closest<HTMLElement>(".ring")!;
    const add = container.querySelector<HTMLElement>('button[aria-label="Add to chat"]')!;
    const mic = container.querySelector<HTMLElement>('button[aria-label="Start voice typing"]')!;
    const middle = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return (rect.top + rect.bottom) / 2;
    };

    // One line: as tall as the buttons and their margin, with the prompt level with them.
    expect(card.getBoundingClientRect().height).toBeLessThanOrEqual(42);
    expect(Math.abs(middle(textarea) - middle(add))).toBeLessThanOrEqual(1);
    expect(Math.abs(middle(mic) - middle(add))).toBeLessThanOrEqual(1);
    expect(container.querySelector('button[aria-label="Send message"]')).toBeNull();

    await setText(textarea, "One\nTwo\nThree");
    const cardRect = card.getBoundingClientRect();
    expect(cardRect.height).toBeGreaterThan(80);
    const send = container.querySelector<HTMLElement>('button[aria-label="Send message"]')!;
    for (const button of [add, send, mic]) {
      expect(cardRect.bottom - button.getBoundingClientRect().bottom).toBeLessThanOrEqual(5);
    }
  });
});
