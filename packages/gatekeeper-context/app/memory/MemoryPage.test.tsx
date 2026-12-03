// @vitest-environment jsdom

import { Toasty } from "@cloudflare/kumo";
import type { RpcStub } from "capnweb";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ContextApi, ContextMemory, ContextMemoryChange, ContextMemoryEntry,
} from "../../src/context-types";
import { ContextApiProvider, PresentationProvider } from "../bridge";
import { MemoryPage } from "./MemoryPage";

// jsdom lacks PointerEvent, which Kumo's Base UI controls dispatch.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, PointerEvent: MouseEvent });

// The app ships in a frame that is sandboxed without `allow-forms` (SandboxedGatekeeperApp in
// workshop-frontend). There a browser submits no form and fires no submit event. jsdom has no
// sandbox, so the event is taken away here: a save must not need it.
document.addEventListener("submit", (event) => {
  event.stopImmediatePropagation();
  event.preventDefault();
}, true);

const limits = { entries: 100, entryLength: 500, totalLength: 8000, keyLength: 64 };

/** The account's Memory behind the page, which other tabs and approved saves change too. */
class FakeMemoryApi {
  on = true;
  failLoads = false;
  #entries: ContextMemoryEntry[];

  constructor(entries: Record<string, string> = {}) {
    this.#entries = Object.entries(entries).map(([key, text]) => this.#entry(key, text));
  }

  #entry(key: string, text: string): ContextMemoryEntry {
    return { key, text, updated: new Date(2026, 10, 30), revision: crypto.randomUUID() };
  }

  #memory(): ContextMemory {
    return { on: this.on, entries: this.on ? [...this.#entries] : [], limits };
  }

  #change(change: () => void, expected: { key: string; revision: string }[]): ContextMemoryChange {
    const applied = expected.every(({ key, revision }) =>
      this.#entries.find((entry) => entry.key === key)?.revision === revision);
    if (applied) change();
    return { applied, memory: this.#memory() };
  }

  /** A change made somewhere else: another tab, or an agent's save the owner approved. */
  changeElsewhere(key: string, text: string | null): void {
    this.#entries = this.#entries.filter((entry) => entry.key !== key);
    if (text !== null) this.#entries.push(this.#entry(key, text));
  }

  /** What Memory holds now, by key. */
  get texts(): Record<string, string> {
    return Object.fromEntries(this.#entries.map((entry) => [entry.key, entry.text]));
  }

  getMemory = vi.fn<ContextApi["getMemory"]>(async () => {
    if (this.failLoads) throw new Error("unreachable");
    return this.#memory();
  });

  addMemoryEntry = vi.fn<ContextApi["addMemoryEntry"]>(async (text, key) => {
    if (text.includes("ghp_")) throw new Error("This looks like a credential.");
    this.#entries.push(this.#entry(key ?? "generated-key", text));
    return this.#memory();
  });

  updateMemoryEntry = vi.fn<ContextApi["updateMemoryEntry"]>(async (key, text, revision) =>
    this.#change(() => this.changeElsewhere(key, text), [{ key, revision }]));

  removeMemoryEntries = vi.fn<ContextApi["removeMemoryEntries"]>(async (entries) =>
    this.#change(() => {
      for (const { key } of entries) this.changeElsewhere(key, null);
    }, entries));

  setMemoryOn = vi.fn<ContextApi["setMemoryOn"]>(async (on) => {
    this.on = on;
    if (!on) this.#entries = [];
    return this.#memory();
  });
}

describe("MemoryPage", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    document.body.replaceChildren();
    root = undefined;
  });

  async function render(api: FakeMemoryApi) {
    const onBack = vi.fn<() => void>();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(
      <ContextApiProvider value={api as unknown as RpcStub<ContextApi>}>
        <PresentationProvider setPresenting={async () => ({ rect: null, willResize: false })}>
          <Toasty>
            <MemoryPage onBack={onBack} />
          </Toasty>
        </PresentationProvider>
      </ContextApiProvider>,
    ));
    return { onBack };
  }

  const text = () => document.body.textContent ?? "";

  // A button a person can press, by its visible text or its accessible name.
  function button(name: string): HTMLButtonElement {
    const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
      !candidate.disabled &&
      (candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name));
    if (!match) throw new Error(`Missing button "${name}"`);
    return match;
  }

  const click = (name: string) => act(async () => button(name).click());

  // The open form's field, by its label (Kumo adds "(optional)" to the key's).
  function field(label: "Key" | "Text"): HTMLTextAreaElement | HTMLInputElement {
    const control = [...document.querySelectorAll("label")].find((candidate) =>
      candidate.textContent?.trim().startsWith(label))?.control;
    if (!(control instanceof HTMLTextAreaElement || control instanceof HTMLInputElement)) {
      throw new Error(`No "${label}" field is open`);
    }
    return control;
  }

  async function type(label: "Key" | "Text", value: string) {
    const control = field(label);
    const prototype = control instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(control, value);
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  const draft = () => document.querySelector<HTMLTextAreaElement>("textarea")?.value;

  it("lists every entry with its key and text, and how full Memory is", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units", city: "Lives in Lisbon" });
    const { onBack } = await render(api);

    for (const shown of ["units", "Prefers metric units", "city", "Lives in Lisbon"]) {
      expect(text()).toContain(shown);
    }
    // Against each limit: entries, all text, one entry.
    expect(text()).toContain("2 / 100");
    expect(text()).toContain("35 / 8,000");
    expect(text()).toContain("500");

    await click("Context & Skills");
    expect(onBack).toHaveBeenCalled();
  });

  it("adds an entry, with a key or without, and keeps the form open on a refusal", async () => {
    const api = new FakeMemoryApi();
    await render(api);

    await click("Add entry");
    await type("Text", "Deploys with ghp_abc");
    await click("Add entry");
    expect(text()).toContain("This looks like a credential.");
    expect(draft()).toBe("Deploys with ghp_abc");

    await type("Text", "Prefers metric units");
    await click("Add entry");
    expect(api.addMemoryEntry).toHaveBeenLastCalledWith("Prefers metric units", undefined);
    expect(text()).toContain("generated-key");
    expect(draft()).toBeUndefined();

    await click("Add entry");
    await type("Text", "Lives in Lisbon");
    await type("Key", "city");
    // Enter in the one-line field saves, as it does in the app's other dialogs.
    // IME composition Enter in the Key field must not submit prematurely.
    await act(async () => field("Key").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
    const ime229 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    Object.defineProperty(ime229, "keyCode", { value: 229 });
    await act(async () => field("Key").dispatchEvent(ime229));
    expect(api.addMemoryEntry).toHaveBeenCalledTimes(2);
    await act(async () => field("Key").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(api.addMemoryEntry).toHaveBeenLastCalledWith("Lives in Lisbon", "city");
    expect(text()).toContain("Lives in Lisbon");
  });

  it("keeps an edit that met a change made elsewhere, and saves it over what the entry says now", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units" });
    await render(api);

    await click("Edit units");
    expect(draft()).toBe("Prefers metric units");
    await type("Text", "Prefers SI units");
    api.changeElsewhere("units", "Prefers imperial units");
    await click("Save");

    // Nothing was written; the page shows the entry as it is now beside the unsaved text.
    expect(api.updateMemoryEntry).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Prefers imperial units");
    expect(draft()).toBe("Prefers SI units");

    await click("Save");
    const [, , revision] = api.updateMemoryEntry.mock.calls[1]!;
    expect(revision).not.toBe(api.updateMemoryEntry.mock.calls[0]![2]);
    expect(draft()).toBeUndefined();
    expect(text()).toContain("Prefers SI units");
    expect(text()).not.toContain("Prefers imperial units");
  });

  it("offers an edit of an entry removed elsewhere as a new entry under the same key", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units", city: "Lives in Lisbon" });
    await render(api);

    await click("Edit units");
    await type("Text", "Prefers SI units");
    api.changeElsewhere("units", null);
    await click("Save");

    expect(api.addMemoryEntry).not.toHaveBeenCalled();
    expect(text()).not.toContain("Prefers metric units");
    expect(draft()).toBe("Prefers SI units");
    await click("Add entry");
    expect(api.addMemoryEntry).toHaveBeenLastCalledWith("Prefers SI units", "units");
    expect(text()).toContain("Prefers SI units");
  });

  it("removes an entry once confirmed, and not one that changed elsewhere meanwhile", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units", city: "Lives in Lisbon" });
    await render(api);

    await click("Remove city");
    expect(api.removeMemoryEntries).not.toHaveBeenCalled();
    await click("Cancel");
    await click("Remove city");
    await click("Remove");
    expect(api.removeMemoryEntries).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("Lives in Lisbon");

    await click("Remove units");
    api.changeElsewhere("units", "Prefers imperial units");
    await click("Remove");
    expect(text()).toContain("Prefers imperial units");
    // Seen as it is now, it can be removed.
    await click("Remove units");
    await click("Remove");
    expect(text()).not.toContain("Prefers imperial units");
  });

  it("does not save an edit over a change that reached the list while the form was open", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units", city: "Lives in Lisbon" });
    await render(api);

    await click("Edit units");
    await type("Text", "Prefers SI units");
    // An agent's save changes the entry, and removing another entry brings the list up to date.
    api.changeElsewhere("units", "Prefers imperial units");
    await click("Remove city");
    await click("Remove");
    await click("Save");

    // The owner began from the earlier text, so the edit waits until they see the change.
    expect(api.texts).toEqual({ units: "Prefers imperial units" });
    expect(text()).toContain("Prefers imperial units");
    expect(draft()).toBe("Prefers SI units");

    await click("Save");
    expect(api.texts).toEqual({ units: "Prefers SI units" });
    expect(draft()).toBeUndefined();
  });

  it("preserves an unsaved edit when removing another entry refreshes a row deleted elsewhere", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units", city: "Lives in Lisbon" });
    await render(api);

    await click("Edit units");
    await type("Text", "Prefers SI units");
    api.changeElsewhere("units", null);
    await click("Remove city");
    await click("Remove");

    expect(text()).toContain("removed somewhere else");
    expect(draft()).toBe("Prefers SI units");
    await click("Add entry");
    expect(api.addMemoryEntry).toHaveBeenLastCalledWith("Prefers SI units", "units");
    expect(text()).toContain("Prefers SI units");
  });

  it("does not remove an entry that changed while the owner was asked to confirm", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units" });
    await render(api);

    await click("Remove units");
    // An agent's save changes the entry, and adding another entry brings the list up to date.
    api.changeElsewhere("units", "Prefers imperial units");
    await click("Add entry");
    await type("Text", "Lives in Lisbon");
    await click("Add entry");
    await click("Remove");

    expect(api.texts).toMatchObject({ units: "Prefers imperial units" });
    expect(text()).toContain("Prefers imperial units");
    // Asked again about the entry as it is now, the owner removes it.
    await click("Remove units");
    await click("Remove");
    expect(api.texts).not.toHaveProperty("units");
  });

  it("turns Memory off only once confirmed, and on again with an empty list", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units" });
    await render(api);
    const toggle = () => document.querySelector<HTMLElement>('[role="switch"]')!;

    await act(async () => toggle().click());
    expect(api.setMemoryOn).not.toHaveBeenCalled();
    await click("Cancel");
    expect(text()).toContain("Prefers metric units");

    await act(async () => toggle().click());
    await click("Turn off and delete");
    expect(api.setMemoryOn).toHaveBeenLastCalledWith(false);
    expect(text()).not.toContain("Prefers metric units");
    expect(() => button("Add entry")).toThrow('Missing button "Add entry"');

    await click("Turn on Memory");
    expect(api.setMemoryOn).toHaveBeenLastCalledWith(true);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(button("Add entry")).toBeTruthy();
  });

  it("offers to try again when Memory cannot be loaded", async () => {
    const api = new FakeMemoryApi({ units: "Prefers metric units" });
    api.failLoads = true;
    await render(api);
    expect(text()).not.toContain("Prefers metric units");
    expect(document.querySelector('[role="switch"]')).toBeNull();

    api.failLoads = false;
    await click("Retry");
    expect(text()).toContain("Prefers metric units");
  });
});
