// The runtime in Chromium, on preact/compat: what the host is told about readiness, what it may
// collect, and the controls a module renders, under real pointer and keyboard input.

import { act } from "preact/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {
  ConfiguratorUIHierarchyItem,
  ConfiguratorUIHierarchyPage,
  ConfiguratorUIOption,
  ConfiguratorUISpec,
  HierarchyPickerProps,
  MultiAutocompleteProps,
} from "../index.ts";
import { Autocomplete } from "./Autocomplete.tsx";
import { Button } from "./Button.tsx";
import { CheckboxList } from "./CheckboxList.tsx";
import { ConfiguratorRoot } from "./ConfiguratorRoot.tsx";
import { Field } from "./Field.tsx";
import { HierarchyPicker } from "./HierarchyPicker.tsx";
import { MultiAutocomplete } from "./MultiAutocomplete.tsx";
import { Notice } from "./Notice.tsx";
import { MAX_OPTIONS, MAX_TEXT_LENGTH, SEARCH_DEBOUNCE_MS } from "./options.ts";
import { RadioCards } from "./RadioCards.tsx";
import { collectResourceUrl, createSession, type ConfiguratorSession } from "./session.ts";
import { createConfiguratorStore } from "./store.ts";

type Spec = ConfiguratorUISpec<null>;

const deferred = <T,>() => Promise.withResolvers<T>();

let root: Root | undefined;
let container: HTMLElement | undefined;

const mount = async (spec: Spec, queries: Record<string, string> = {}) => {
  const setSelectionReady = vi.fn<(ready: boolean) => void>();
  const session: ConfiguratorSession = createSession(
    { spec, ui: null, store: createConfiguratorStore(spec.initial, queries), ensureResources: vi.fn() },
    setSelectionReady);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(() => root!.render(<ConfiguratorRoot session={session} />));
  return {
    session,
    readiness: () => setSelectionReady.mock.calls.map(([ready]) => ready),
    values: () => session.store.getState().values,
  };
};

const tools = Array.from({ length: 12 }, (_, index) => ({ value: `tool-${index}`, title: `Tool ${index}` }));

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

const Broken = ({ broken }: { broken: boolean }) => {
  if (broken) throw new Error("component failure");
  return <p>Fine</p>;
};

describe("readiness", () => {
  it("reports ready once rendered when the module has no readiness predicate", async () => {
    const { readiness } = await mount({ initial: {}, resourceUrl: () => "https://example.com/", render: () => <p>Hi</p> });
    expect(readiness()).toEqual([true]);
  });

  it("follows the predicate, and is never ready when the first render fails", async () => {
    const { readiness, session } = await mount({
      initial: { name: null },
      isReady: ({ values }) => Boolean(values.name),
      resourceUrl: () => "https://example.com/",
      render: () => <p>Hi</p>,
    });
    expect(readiness()).toEqual([false]);
    await act(() => session.store.setValues({ name: "x" }));
    expect(readiness()).toEqual([false, true]);

    vi.spyOn(console, "error").mockImplementation(() => {});
    act(() => root?.unmount());
    const failing = await mount({
      initial: {},
      resourceUrl: () => "https://example.com/",
      render: () => { throw new Error("first render failure"); },
    });
    expect(failing.readiness()).toEqual([false]);
    // The notice shows the error's whole stack.
    await expect.element(page.getByText("first render failure", { exact: false })).toBeVisible();
  });

  it("keeps the last good form on screen when a later render fails, and recovers with it", async () => {
    const { readiness, session } = await mount({
      initial: { fail: null },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => {
        if (values.fail) throw new Error("state-driven failure");
        return <button type="button" onClick={() => setValues({ fail: "yes" })}>Break</button>;
      },
    });
    await userEvent.click(page.getByRole("button", { name: "Break" }));
    expect(readiness()).toEqual([true, false]);
    await expect.element(page.getByRole("button", { name: "Break" })).toBeVisible();
    await expect(collectResourceUrl(session)).rejects.toThrow(/failed to render its current state/i);

    await act(() => session.store.setValues({ fail: null }));
    expect(readiness()).toEqual([true, false, true]);
    await expect(collectResourceUrl(session)).resolves.toBe("https://example.com/");
  });

  it("withdraws readiness while a runtime component throws on what the module gave it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { readiness, session } = await mount({
      initial: { broken: null },
      resourceUrl: () => "https://example.com/",
      render: ({ values }) => <Broken broken={Boolean(values.broken)} />,
    });
    await act(() => session.store.setValues({ broken: "yes" }));
    await expect.element(page.getByText("component failure", { exact: false })).toBeVisible();
    expect(readiness().at(-1)).toBe(false);
    await expect(collectResourceUrl(session)).rejects.toThrow(/failed to render its current state/i);

    await act(() => session.store.setValues({ broken: null }));
    await expect.element(page.getByText("Fine")).toBeVisible();
    expect(readiness().at(-1)).toBe(true);
  });

  // The host reports the viewport on every frame its modal scrolls; none of it reaches the module.
  it("neither re-renders the module nor re-reports readiness for what only the controls read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const render = vi.fn<Spec["render"]>(({ values }) => <Broken broken={Boolean(values.broken)} />);
    const { readiness, session } = await mount({ initial: { broken: "yes" }, resourceUrl: () => "https://example.com/", render });
    await expect.element(page.getByText("component failure", { exact: false })).toBeVisible();
    const posted = readiness();

    for (const iframeTop of [10, 20, 30]) {
      await act(() => session.store.setViewport({ iframeTop, viewportHeight: 800 }));
    }
    await act(() => session.store.requestPopupClose());
    expect(readiness()).toEqual(posted);
    expect(render).toHaveBeenCalledOnce();
  });
});

const checkboxSpec = (loadOptions: () => Promise<ConfiguratorUIOption[]>, disabled = false): Spec => ({
  initial: { tools: null },
  resourceUrl: () => "https://example.com/",
  render: ({ values, setValues }) => (
    <Field label="Tools">
      <CheckboxList name="tools" value={values.tools} disabled={disabled} loadOptions={loadOptions}
        onChange={next => setValues({ tools: next })} />
    </Field>
  ),
});

/** A CheckboxList whose options, and so its name, depend on the chosen server. */
const serverToolsSpec = (load: (server: string) => Promise<ConfiguratorUIOption[]>): Spec => ({
  initial: { server: "a", tools: null },
  resourceUrl: () => "https://example.com/",
  render: ({ values, setValues }) => (
    <Field label="Tools">
      <CheckboxList name={`tools:${values.server}`} value={values.tools}
        loadOptions={() => load(values.server!)} onChange={next => setValues({ tools: next })} />
    </Field>
  ),
});

describe("CheckboxList", () => {
  it("selects in the options' order and offers bulk actions on what is shown", async () => {
    const { values } = await mount(checkboxSpec(async () => tools));
    await userEvent.click(page.getByRole("checkbox", { name: "Tool 3", exact: true }));
    await userEvent.click(page.getByRole("checkbox", { name: "Tool 1", exact: true }));
    expect(values().tools).toBe("tool-1,tool-3");
    await expect.element(page.getByText("2 of 12 selected")).toBeVisible();

    await userEvent.fill(page.getByRole("searchbox", { name: "Filter options" }), "Tool 1");
    await userEvent.click(page.getByRole("button", { name: "Select 3 shown" }));
    expect(values().tools).toBe("tool-1,tool-3,tool-10,tool-11");
    await userEvent.click(page.getByRole("button", { name: "Clear 3 shown" }));
    expect(values().tools).toBe("tool-3");
  });

  it("names an option by its title, describes it by the rest, and toggles it from anywhere on its row", async () => {
    const { values } = await mount(checkboxSpec(async () => [
      { value: "search", title: "Search issues", subtitle: "Find issues by text.", meta: "read-only" },
      { value: "create", title: "Create issue", meta: "needs approval" },
    ]));
    await expect.element(page.getByRole("checkbox", { name: "Search issues", exact: true }))
      .toHaveAccessibleDescription("Find issues by text. read-only");
    await userEvent.click(page.getByText("Find issues by text."));
    expect(values().tools).toBe("search");
    await userEvent.click(page.getByText("needs approval"));
    expect(values().tools).toBe("search,create");
  });

  // Partly selected, so an enabled list would offer both Select all and Clear.
  it("offers no way to change the selection while disabled", async () => {
    await mount({ ...checkboxSpec(async () => tools, true), initial: { tools: "tool-1" } });
    await expect.element(page.getByText("1 of 12 selected")).toBeVisible();
    await expect.element(page.getByRole("checkbox", { name: "Tool 1", exact: true })).toBeDisabled();
    expect(page.getByRole("button", { name: "Select all" }).elements()).toEqual([]);
    expect(page.getByRole("button", { name: "Clear" }).elements()).toEqual([]);
  });

  it("blocks readiness and collection while its options failed to load, unless it is disabled", async () => {
    const options = deferred<ConfiguratorUIOption[]>();
    const { readiness, session } = await mount(checkboxSpec(() => options.promise));
    options.reject(new Error("options unavailable"));
    await expect.element(page.getByText("options unavailable")).toBeVisible();
    expect(readiness()).toEqual([true, false]);
    await expect(collectResourceUrl(session)).rejects.toThrow(/options did not load/i);

    act(() => root?.unmount());
    const disabled = await mount(checkboxSpec(() => Promise.reject(new Error("offline")), true));
    await expect.element(page.getByText("offline")).toBeVisible();
    expect(disabled.readiness()).toEqual([true]);
  });

  it("keeps each name's options for the life of the frame, and retries a failed load", async () => {
    let serverBFails = true;
    const load = vi.fn(async (server: string) => {
      if (server === "b" && serverBFails) {
        serverBFails = false;
        throw new Error("b unavailable");
      }
      return tools;
    });
    const { readiness, session } = await mount(serverToolsSpec(load));
    const tool = page.getByRole("checkbox", { name: "Tool 1", exact: true });
    await expect.element(tool).toBeVisible();
    await act(() => session.store.setValues({ server: "b" }));
    await expect.element(page.getByText("b unavailable")).toBeVisible();

    await act(() => session.store.setValues({ server: "a" }));
    expect(page.getByText("Loading...").elements()).toEqual([]);
    await expect.element(tool).toBeVisible();
    const before = readiness().length;
    await act(() => session.store.setValues({ server: "b" }));
    await expect.element(tool).toBeVisible();
    expect(load.mock.calls).toEqual([["a"], ["b"], ["b"]]);
    // The retry starts clean: the old failure never comes back to withdraw readiness.
    expect(readiness().slice(before)).not.toContain(false);
  });

  it("shares a load still in flight when its name comes back", async () => {
    const pending = deferred<ConfiguratorUIOption[]>();
    const load = vi.fn((server: string) => server === "a" ? pending.promise : Promise.resolve(tools));
    const { session } = await mount(serverToolsSpec(load));
    await act(() => session.store.setValues({ server: "b" }));
    await act(() => session.store.setValues({ server: "a" }));
    pending.resolve(tools);
    await expect.element(page.getByRole("checkbox", { name: "Tool 1", exact: true })).toBeVisible();
    expect(load.mock.calls).toEqual([["a"], ["b"]]);
  });

  // Preact runs effects a frame after it renders, and a load can settle in between.
  it("shows a load in flight that settles between its name's render and effect", async () => {
    const pending = deferred<ConfiguratorUIOption[]>();
    const load = vi.fn((server: string) => server === "a" ? pending.promise : Promise.resolve(tools));
    const { session } = await mount(serverToolsSpec(load));
    await act(() => session.store.setValues({ server: "b" }));
    await expect.element(page.getByRole("checkbox", { name: "Tool 1", exact: true })).toBeVisible();

    // Outside act, which would run the effect before the load could settle.
    session.store.setValues({ server: "a" });
    await Promise.resolve();
    expect(page.getByText("Loading...").elements()).toHaveLength(1);
    pending.resolve(tools);
    await expect.element(page.getByRole("checkbox", { name: "Tool 1", exact: true })).toBeVisible();
  });

  it("starts a list with a new name unfiltered, and gives a name it had before its filter back", async () => {
    const { session } = await mount(serverToolsSpec(async server => tools.map(tool => ({ ...tool, title: `${server} ${tool.title}` }))));
    const filter = page.getByRole("searchbox", { name: "Filter options" });
    await userEvent.fill(filter, "a Tool 1");
    await act(() => session.store.setValues({ server: "b" }));
    await expect.element(filter).toHaveValue("");
    await expect.element(page.getByRole("checkbox", { name: "b Tool 11", exact: true })).toBeVisible();

    await act(() => session.store.setValues({ server: "a" }));
    await expect.element(filter).toHaveValue("a Tool 1");
    await expect.element(page.getByRole("button", { name: "Select 3 shown" })).toBeVisible();
  });
});

describe("RadioCards", () => {
  it.each([false, true])("names the group after its field and each option after its own title, and chooses by click and arrow key (compact: %s)", async compact => {
    await mount({
      initial: { mode: "all" },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => (
        <Field label="Tools">
          <RadioCards compact={compact} value={values.mode} onChange={mode => setValues({ mode })} options={[
            { value: "all", title: "All tools", description: "Every tool." },
            { value: "choose", title: "Choose tools", description: "Only the ones ticked." },
          ]} />
        </Field>
      ),
    });
    await expect.element(page.getByRole("radiogroup", { name: "Tools" })).toBeVisible();
    await expect.element(page.getByRole("radio", { name: /^All tools/ })).toBeChecked();
    await userEvent.click(page.getByText("Choose tools"));
    await expect.element(page.getByRole("radio", { name: /^Choose tools/ })).toBeChecked();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(page.getByRole("radio", { name: /^All tools/ })).toBeChecked();
    await expect.element(page.getByRole("radio", { name: /^All tools/ })).toHaveFocus();
  });

  it.each([false, true])("keeps a disabled option unselectable by click and arrow key (compact: %s)", async compact => {
    await mount({
      initial: { mode: "read" },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => (
        <Field label="Access">
          <RadioCards compact={compact} value={values.mode} onChange={mode => setValues({ mode })} options={[
            { value: "read", title: "Read only", description: "Read events." },
            { value: "write", title: "Read and change events", description: "Your account can only read this calendar.", disabled: true },
          ]} />
        </Field>
      ),
    });
    const read = page.getByRole("radio", { name: /^Read only/ });
    const write = page.getByRole("radio", { name: /^Read and change events/ });
    await expect.element(read).toBeChecked();
    await expect.element(write).toBeDisabled();
    await userEvent.click(page.getByText("Read and change events"), { force: true });
    await expect.element(read).toBeChecked();
    await expect.element(write).not.toBeChecked();
    await userEvent.click(page.getByText("Read only"));
    await expect.element(read).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(read).toBeChecked();
    await expect.element(read).toHaveFocus();
    await expect.element(write).not.toBeChecked();
  });

  it.each([false, true])("moves the Tab stop when an option becomes disabled and restores it when re-enabled (compact: %s)", async compact => {
    await mount({
      initial: { mode: "write", readOnly: "0" },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => {
        const readOnly = values.readOnly === "1";
        return (
          <div>
            <button type="button" onClick={() => setValues({ readOnly: "1" })}>Pick reader</button>
            <button type="button" onClick={() => setValues({ readOnly: "0" })}>Pick writer</button>
            <Field label="Access">
              <RadioCards
                compact={compact}
                value={readOnly ? "read" : values.mode}
                onChange={mode => setValues({ mode })}
                options={[
                  { value: "read", title: "Read only", description: "Read events." },
                  { value: "write", title: "Read and change events", description: "Change events.", disabled: readOnly },
                ]}
              />
            </Field>
          </div>
        );
      },
    });
    const pickReader = page.getByRole("button", { name: "Pick reader" });
    const pickWriter = page.getByRole("button", { name: "Pick writer" });
    const read = page.getByRole("radio", { name: /^Read only/ });
    const write = page.getByRole("radio", { name: /^Read and change events/ });
    await userEvent.click(page.getByText("Read and change events"));
    await expect.element(write).toBeChecked();
    await expect.element(write).toHaveAttribute("tabindex", "0");

    await userEvent.click(pickReader);
    await expect.element(read).toBeChecked();
    await expect.element(write).toBeDisabled();
    await expect.element(read).toHaveAttribute("tabindex", "0");
    await expect.element(write).toHaveAttribute("tabindex", "-1");
    await expect.element(pickReader).toHaveFocus();

    await userEvent.tab();
    await expect.element(pickWriter).toHaveFocus();
    await userEvent.tab();
    await expect.element(read).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(read).toBeChecked();
    await expect.element(read).toHaveFocus();

    await userEvent.click(pickWriter);
    await expect.element(write).toBeEnabled();
    await expect.element(write).toBeChecked();
    await expect.element(write).toHaveAttribute("tabindex", "0");
    await expect.element(read).toHaveAttribute("tabindex", "-1");
    await expect.element(pickWriter).toHaveFocus();

    await userEvent.tab();
    await expect.element(write).toHaveFocus();
  });

  it.each([false, true])("moves focus to the checked enabled radio when the focused option is disabled asynchronously (compact: %s)", async compact => {
    let disableWrite!: () => void;
    await mount({
      initial: { mode: "write", readOnly: "0" },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => {
        disableWrite = () => setValues({ readOnly: "1" });
        const readOnly = values.readOnly === "1";
        return (
          <div>
            <button type="button">Earlier control</button>
            <Field label="Access">
              <RadioCards
                compact={compact}
                value={readOnly ? "read" : values.mode}
                onChange={mode => setValues({ mode })}
                options={[
                  { value: "read", title: "Read only", description: "Read events." },
                  { value: "write", title: "Read and change events", description: "Change events.", disabled: readOnly },
                ]}
              />
            </Field>
            <button type="button">Later control</button>
          </div>
        );
      },
    });
    const earlier = page.getByRole("button", { name: "Earlier control" });
    const later = page.getByRole("button", { name: "Later control" });
    const read = page.getByRole("radio", { name: /^Read only/ });
    const write = page.getByRole("radio", { name: /^Read and change events/ });
    await userEvent.click(page.getByText("Read and change events"));
    await expect.element(write).toHaveFocus();

    disableWrite();
    await expect.element(read).toBeChecked();
    await expect.element(write).toBeDisabled();
    await expect.element(read).toHaveFocus();
    await expect.element(read).toHaveAttribute("tabindex", "0");
    await expect.element(write).toHaveAttribute("tabindex", "-1");
    await expect.element(earlier).not.toHaveFocus();

    await userEvent.tab();
    await expect.element(later).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect.element(read).toHaveFocus();
  });

  it.each([false, true])("does not steal focus back into a group the user has left (compact: %s)", async compact => {
    let disableBoth!: () => void;
    await mount({
      initial: { first: "write", second: "write", readOnly: "0" },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => {
        disableBoth = () => setValues({ readOnly: "1" });
        const readOnly = values.readOnly === "1";
        return (
          <div>
            <p>Blank space</p>
            <Field label="First access">
              <RadioCards
                compact={compact}
                value={readOnly ? "read" : values.first}
                onChange={first => setValues({ first })}
                options={[
                  { value: "read", title: "First read", description: "Read events." },
                  { value: "write", title: "First write", description: "Change events.", disabled: readOnly },
                ]}
              />
            </Field>
            <Field label="Second access">
              <RadioCards
                compact={compact}
                value={readOnly ? "read" : values.second}
                onChange={second => setValues({ second })}
                options={[
                  { value: "read", title: "Second read", description: "Read events." },
                  { value: "write", title: "Second write", description: "Change events.", disabled: readOnly },
                ]}
              />
            </Field>
          </div>
        );
      },
    });
    const firstRead = page.getByRole("radio", { name: /^First read/ });
    const firstWrite = page.getByRole("radio", { name: /^First write/ });
    const secondRead = page.getByRole("radio", { name: /^Second read/ });
    const secondWrite = page.getByRole("radio", { name: /^Second write/ });

    // Focus first group, then move focus to second group and disable both in one update.
    await userEvent.click(page.getByText("First write"));
    await expect.element(firstWrite).toHaveFocus();
    await userEvent.click(page.getByText("Second write"));
    await expect.element(secondWrite).toHaveFocus();

    disableBoth();
    await expect.element(secondRead).toHaveFocus();
    await expect.element(firstRead).not.toHaveFocus();
  });

  it.each([false, true])("does not steal focus after the user clicks blank space outside the group (compact: %s)", async compact => {
    let disableWrite!: () => void;
    await mount({
      initial: { mode: "write", readOnly: "0" },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => {
        disableWrite = () => setValues({ readOnly: "1" });
        const readOnly = values.readOnly === "1";
        return (
          <div>
            <p>Blank space</p>
            <input aria-label="Calendar" />
            <Field label="Access">
              <RadioCards
                compact={compact}
                value={readOnly ? "read" : values.mode}
                onChange={mode => setValues({ mode })}
                options={[
                  { value: "read", title: "Read only", description: "Read events." },
                  { value: "write", title: "Read and change events", description: "Change events.", disabled: readOnly },
                ]}
              />
            </Field>
          </div>
        );
      },
    });
    const calendar = page.getByRole("textbox", { name: "Calendar" });
    const read = page.getByRole("radio", { name: /^Read only/ });
    const write = page.getByRole("radio", { name: /^Read and change events/ });

    await userEvent.click(page.getByText("Read and change events"));
    await expect.element(write).toHaveFocus();
    await userEvent.click(page.getByText("Blank space"));
    await expect.element(write).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);

    disableWrite();
    await expect.element(read).toBeChecked();
    await expect.element(write).toBeDisabled();
    await expect.element(read).not.toHaveFocus();
    await expect.element(calendar).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });
});

const autocompleteSpec = (loadOptions: (query: string) => Promise<ConfiguratorUIOption[]>, onClear?: () => void): Spec => ({
  initial: { folderId: null },
  resourceUrl: () => "https://example.com/",
  render: ({ values, setValues }) => (
    <Field label="Folder">
      <Autocomplete name="folderId" value={values.folderId} placeholder="Search folders..."
        loadOptions={loadOptions} onClear={onClear} onChange={next => setValues({ folderId: next })} />
    </Field>
  ),
});
/**
 * Picks as the Google configurators do: withdraws the old value, then sets the new one once the
 * pick's (here simulated) inspection settles, so one pick renders the field twice.
 */
const inspectingSpec = (loadOptions: (query: string) => Promise<ConfiguratorUIOption[]>): Spec => ({
  initial: { folderId: null, inspected: null },
  resourceUrl: () => "https://example.com/",
  render: ({ values, setValues }) => (
    <div>
      <Field label="Folder">
        <Autocomplete name="folderId" value={values.folderId} placeholder="Search folders..."
          loadOptions={loadOptions}
          onChange={folderId => {
            setValues({ folderId: null, inspected: null });
            if (folderId) void Promise.resolve().then(() => setValues({ folderId, inspected: folderId }));
          }} />
      </Field>
      {values.inspected ? <p>{`Inspected ${values.inspected}`}</p> : null}
    </div>
  ),
});
const folders = async (query: string) => ["Projects", "Proposals", "Personal"]
  .filter(title => title.toLowerCase().includes(query.toLowerCase()))
  .map(title => ({ value: title.toLowerCase(), title, subtitle: "My Drive" }));
const input = () => page.getByRole("combobox", { name: "Folder" });

describe("Autocomplete", () => {
  it("searches as the user types and selects with the keyboard", async () => {
    const loadOptions = vi.fn(folders);
    const { values } = await mount(autocompleteSpec(loadOptions));
    await userEvent.click(input());
    await userEvent.keyboard("pro");
    await expect.element(page.getByRole("option", { name: /Proposals/ })).toBeVisible();
    expect(loadOptions).toHaveBeenLastCalledWith("pro");
    await expect.element(page.getByRole("option", { name: /Personal/ })).not.toBeInTheDocument();

    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(values().folderId).toBe("proposals");
    await expect.element(input()).toHaveValue("Proposals");
  });

  it("searches for what was typed into a closed field", async () => {
    const loadOptions = vi.fn(folders);
    await mount(autocompleteSpec(loadOptions));
    await userEvent.tab();
    await userEvent.keyboard("x");
    // Filtered by text, since the form's notice announcer is a status too.
    await expect.element(page.getByRole("status").filter({ hasText: "No matches." })).toBeVisible();
    expect(loadOptions).toHaveBeenLastCalledWith("x");
  });

  // The debounce delays the next request, not the withdrawal of the last one's answer: otherwise a
  // quick Enter picks a stale option, and a late reply to an earlier query reappears.
  it("withdraws earlier results as soon as the user types, even if they arrive later", async () => {
    const requests = new Map<string, PromiseWithResolvers<ConfiguratorUIOption[]>>();
    const loadOptions = vi.fn((query: string) => {
      const request = deferred<ConfiguratorUIOption[]>();
      requests.set(query, request);
      return request.promise;
    });
    await mount(autocompleteSpec(loadOptions));
    await userEvent.click(input());
    await expect.poll(() => requests.has("")).toBe(true);

    await userEvent.keyboard("pro");
    await act(async () => requests.get("")!.resolve(await folders("")));
    expect(requests.has("pro")).toBe(false);
    expect(page.getByRole("option").elements()).toEqual([]);
    await expect.element(page.getByRole("status").filter({ hasText: "Loading..." })).toBeVisible();

    await expect.poll(() => requests.has("pro")).toBe(true);
    await act(async () => requests.get("pro")!.resolve(await folders("pro")));
    await expect.element(page.getByRole("option", { name: /Proposals/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Personal/ })).not.toBeInTheDocument();
  });

  it("abandons a choice when the user types over it, and clears through onClear", async () => {
    const onClear = vi.fn();
    const { values, session } = await mount(autocompleteSpec(folders, onClear));
    await userEvent.click(input());
    await userEvent.click(page.getByRole("option", { name: /Projects/ }));
    expect(values().folderId).toBe("projects");

    await userEvent.type(input(), "x");
    expect(values().folderId).toBeNull();

    await act(() => session.store.setValues({ folderId: "projects" }));
    await userEvent.click(page.getByRole("button", { name: "Clear selection" }));
    expect(onClear).toHaveBeenCalledOnce();
    await expect.element(input()).toHaveValue("");
  });

  // Base UI keeps the popup open when its clear button empties the input.
  it("lists everything again when a choice is cleared with the popup open", async () => {
    const loadOptions = vi.fn(folders);
    await mount(autocompleteSpec(loadOptions));
    await userEvent.click(input());
    await userEvent.click(page.getByRole("option", { name: /Projects/ }));
    await userEvent.click(input());
    await expect.element(page.getByRole("option", { name: /Proposals/ })).not.toBeInTheDocument();

    // Not by role: while the popup is open, Base UI hides everything outside it from the a11y tree.
    await userEvent.click(page.elementLocator(document.querySelector('[aria-label="Clear selection"]')!));
    await expect.element(page.getByRole("option", { name: /Proposals/ })).toBeVisible();
    expect(loadOptions).toHaveBeenLastCalledWith("");
  });

  it("shows a pre-filled value as typed text until it has a title", async () => {
    const spec = autocompleteSpec(folders);
    spec.initial = { folderId: "F1" };
    await mount(spec, { folderId: "F1" });
    await expect.element(input()).toHaveValue("F1");
  });

  it("shows a value the module sets into a blank field, but not over what the user typed", async () => {
    const { session } = await mount(autocompleteSpec(folders));
    await act(() => session.store.setValues({ folderId: "projects" }));
    await expect.element(input()).toHaveValue("projects");

    await userEvent.fill(input(), "pro");
    await act(() => session.store.setValues({ folderId: "proposals" }));
    await expect.element(input()).toHaveValue("pro");
  });

  it("shows a value the module set while the field was not rendered, once it is", async () => {
    const spec = autocompleteSpec(folders);
    const render = spec.render;
    spec.initial = { folderId: null, shown: null };
    spec.render = context => context.values.shown ? render(context) : null;
    const { session } = await mount(spec);
    await act(() => session.store.setValues({ folderId: "projects" }));
    await act(() => session.store.setValues({ shown: "yes" }));
    await expect.element(input()).toHaveValue("projects");
  });

  it("keeps what is typed into a field revealed with a value, even before its effects have run", async () => {
    const spec = autocompleteSpec(folders);
    const render = spec.render;
    spec.initial = { folderId: null, shown: null };
    spec.render = context => context.values.shown ? render(context) : null;
    const { session, values } = await mount(spec);
    await act(() => session.store.setValues({ folderId: "projects" }));
    // Outside `act`, so the reveal renders on its own schedule and its passive effects wait for a frame.
    session.store.setValues({ shown: "yes" });
    const rendered = Promise.withResolvers<void>();
    setTimeout(rendered.resolve);
    await rendered.promise;
    const field = container!.querySelector<HTMLInputElement>("input[role=combobox]")!;
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "x");
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await expect.element(input()).toHaveValue("x");
    expect(values().folderId).toBeNull();
  });

  it("keeps focus and stays closed when a pick renders the field twice", async () => {
    const loadOptions = vi.fn(folders);
    await mount(inspectingSpec(loadOptions));
    await userEvent.click(input());
    await userEvent.click(page.getByRole("option", { name: /Projects/ }));
    await expect.element(page.getByText("Inspected projects")).toBeVisible();
    await expect.element(input()).toHaveFocus();
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    expect(loadOptions).toHaveBeenCalledOnce();
  });

  it("lists suggestions for what is typed over a pick that renders the field twice", async () => {
    const loadOptions = vi.fn(folders);
    await mount(inspectingSpec(loadOptions));
    await userEvent.click(input());
    await userEvent.click(page.getByRole("option", { name: /Projects/ }));
    await expect.element(page.getByText("Inspected projects")).toBeVisible();

    await userEvent.fill(input(), "Pro");
    await expect.element(page.getByText("Inspected projects")).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /Proposals/ })).toBeVisible();
    expect(loadOptions).toHaveBeenLastCalledWith("Pro");
  });

  // Preact runs effects a frame after it renders, and a click can land in between.
  it("keeps the focus it was given before its first effects ran", async () => {
    const spec = autocompleteSpec(folders);
    const session = createSession(
      { spec, ui: null, store: createConfiguratorStore(spec.initial), ensureResources: vi.fn() }, () => {});
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    // Outside act, which would run the effects at once.
    root.render(<ConfiguratorRoot session={session} />);
    const field = input().element() as HTMLInputElement;
    field.focus();
    // Preact flushes effects in a task its next animation frame queues; this one is queued after it.
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
    expect(document.activeElement).toBe(field);
  });
});

const PEOPLE = [
  { value: "ada", title: "Ada Lovelace", subtitle: "ada@example.com" },
  { value: "alan", title: "Alan Turing" },
  { value: "grace", title: "Grace Hopper" },
];
const people = async (query: string) =>
  PEOPLE.filter(person => person.title.toLowerCase().includes(query.toLowerCase()));
/** Looks up what it is asked for and nothing else, as a gatekeeper's batch lookup does. */
const lookUp = async (values: readonly string[]) => PEOPLE.filter(person => values.includes(person.value));

type MultiSetup = Partial<Pick<MultiAutocompleteProps, "loadOptions" | "resolveOptions" | "disabled">> & {
  people?: string | null;
};
/**
 * A MultiAutocomplete whose name, and so whatever it searched or looked up, depends on the team,
 * and which `locked` disables, as a field that depends on another is.
 */
const multiSpec = ({ loadOptions = people, resolveOptions, disabled = false, people: initial = null }: MultiSetup = {}): Spec => ({
  initial: { team: "a", locked: null, people: initial },
  resourceUrl: ({ values }) => `https://example.com/${values.team}/${values.people ?? ""}`,
  render: ({ values, setValues }) => (
    <Field label="People">
      <MultiAutocomplete name={`people:${values.team}`} value={values.people} placeholder="Search people..."
        loadOptions={loadOptions} resolveOptions={resolveOptions} disabled={disabled || Boolean(values.locked)}
        onChange={next => setValues({ people: next })} />
    </Field>
  ),
});
const peopleInput = () => page.getByRole("combobox", { name: "People" });
// From the DOM, not by role: while the popup is open, Base UI hides everything outside it from the
// a11y tree.
const chipRemovers = () => Array.from(container!.querySelectorAll<HTMLButtonElement>('[aria-label^="Remove "]'));
const chips = () => chipRemovers().map(remover => remover.getAttribute("aria-label")!.slice("Remove ".length));
const removeChip = (title: string) =>
  userEvent.click(page.elementLocator(chipRemovers().find(remover => remover.ariaLabel === `Remove ${title}`)!));
/** Waits out the search debounce, so a search still due would have gone out. */
const pastDebounce = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, SEARCH_DEBOUNCE_MS + 100);
  return promise;
};
// As an IME composes, and commits what it composed. Importing Playwright's CDP augmentation would
// add Node globals to the browser TS project.
const sendCdp = async (method: string, params: object) => {
  const session = cdp();
  if (!("send" in session) || typeof session.send !== "function") throw new Error("Composing needs Chromium CDP.");
  await session.send(method, params);
};
const compose = (text: string) => sendCdp("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
const commit = (text: string) => sendCdp("Input.insertText", { text });
const popupHeight = () => Number.parseFloat(document.body.style.getPropertyValue("--configurator-popup-max-height"));
const popup = () => document.querySelector("[data-side]")!;
const inputTop = () => peopleInput().element().getBoundingClientRect().top;
// Where the popup opens under, with Kumo's chips below it.
const inputBottom = () => (peopleInput().element() as HTMLElement).getBoundingClientRect().bottom;
const chipsBottom = () => (peopleInput().element() as HTMLElement).parentElement!.getBoundingClientRect().bottom;
const titled = (values: readonly string[]) => values.map(value => ({ value, title: `Person ${value}` }));
/** One id more than a batch holds, and a lookup whose first, full batch waits for the test. */
const overfullLookup = () => {
  const ids = Array.from({ length: MAX_OPTIONS + 1 }, (_, index) => `id-${index}`);
  const firstBatch = deferred<ConfiguratorUIOption[]>();
  const resolveOptions = vi.fn((values: readonly string[]) =>
    values.length === MAX_OPTIONS ? firstBatch.promise : Promise.resolve(titled(values)));
  return { ids, firstBatch, resolveOptions };
};

/** A people field `above` px down the form. */
const mountUnder = (Control: typeof Autocomplete | typeof MultiAutocomplete, above: number) => mount({
  initial: { people: null },
  resourceUrl: () => "https://example.com/",
  render: ({ values, setValues }) => (
    <div>
      <div style={{ height: above }} />
      <Field label="People">
        <Control name="people" value={values.people} placeholder="Search people..."
          loadOptions={people} onChange={next => setValues({ people: next })} />
      </Field>
    </div>
  ),
});
// Kumo's 4px from the input, on the one side of it or the other, once placed.
const expectPopupAbove = () => expect.poll(() => inputTop() - popup().getBoundingClientRect().bottom).toBeCloseTo(4, 0);
const expectPopupBelow = () => expect.poll(() => popup().getBoundingClientRect().top - inputBottom()).toBeCloseTo(4, 0);

describe.each([
  ["Autocomplete", Autocomplete],
  ["MultiAutocomplete", MultiAutocomplete],
])("%s's popup, short of room below", (_, Control) => {
  it("keeps to what room there is, when there is less above", async () => {
    const { session } = await mountUnder(Control, 0);
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight: 800, visibleTop: 0 }));
    await userEvent.click(peopleInput());
    await expect.poll(popupHeight).toBe(240);

    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight: inputBottom() + 12 + 54, visibleTop: 0 }));
    await expect.poll(popupHeight).toBeCloseTo(54, 0);
    await expectPopupBelow();

    // No room at all, either way: CSS would ignore a negative height, and so not limit it.
    await act(() => session.store.setViewport({ iframeTop: -inputBottom(), viewportHeight: 6, visibleTop: 0 }));
    await expect.poll(popupHeight).toBe(0);
  });

  it("does not go above an input scrolled past the bottom of what the host shows", async () => {
    const { session } = await mountUnder(Control, 200);
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight: 800, visibleTop: 0 }));
    await userEvent.click(peopleInput());
    await expect.poll(popupHeight).toBe(240);
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight: inputTop() - 20, visibleTop: 0 }));
    await expect.poll(popupHeight).toBe(0);
    await expectPopupBelow();
  });

  it("goes above while there is more room there, and below again once there is enough", async () => {
    const { session, values } = await mountUnder(Control, 200);
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight: 800, visibleTop: 0 }));
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
    await expectPopupBelow();

    // The frame's top `hidden` pixels are cut off: none, scrolled past the host's viewport, and past
    // the top of a scroll area 30px down it.
    for (const { hidden, visibleTop } of [{ hidden: 0, visibleTop: 0 }, { hidden: 80, visibleTop: 0 }, { hidden: 80, visibleTop: 30 }]) {
      const iframeTop = visibleTop - hidden;
      await act(() => session.store.setViewport({ iframeTop, viewportHeight: iframeTop + inputBottom() + 12 + 54, visibleTop }));
      await expectPopupAbove();
      expect(popupHeight()).toBeCloseTo(inputTop() - hidden - 12, 0);
      expect(popup().getBoundingClientRect().top).toBeGreaterThanOrEqual(hidden);

      await act(() => session.store.setViewport({ iframeTop, viewportHeight: 800, visibleTop }));
      await expectPopupBelow();
      expect(popupHeight()).toBe(240);
    }

    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight: inputBottom() + 12 + 54, visibleTop: 0 }));
    await expectPopupAbove();
    // It stays by the input as a search leaves it fewer options, and so shorter.
    const { height } = popup().getBoundingClientRect();
    await userEvent.keyboard("love");
    await expect.element(page.getByRole("option", { name: /Alan Turing/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
    expect(popup().getBoundingClientRect().height).toBeLessThan(height);
    await expectPopupAbove();
    await userEvent.click(page.getByRole("option", { name: /Ada Lovelace/ }));
    expect(values().people).toBe("ada");
  });
});

describe("MultiAutocomplete", () => {
  it("searches as the user types, picks several, and shows them as chips in the order picked", async () => {
    const loadOptions = vi.fn(people);
    const { values } = await mount(multiSpec({ loadOptions }));
    await userEvent.click(peopleInput());
    await userEvent.click(page.getByRole("option", { name: /Grace Hopper/ }));
    // A pick from an unsearched list leaves it open for the next.
    await userEvent.click(page.getByRole("option", { name: /Ada Lovelace/ }));
    expect(values().people).toBe("grace,ada");

    await userEvent.keyboard("tur");
    await expect.element(page.getByRole("option", { name: /Alan Turing/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Grace Hopper/ })).not.toBeInTheDocument();
    expect(loadOptions).toHaveBeenLastCalledWith("tur");
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(values().people).toBe("grace,ada,alan");
    // A pick from a search closes it, and the search goes with it.
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await expect.element(peopleInput()).toHaveValue("");
    expect(chips()).toEqual(["Grace Hopper", "Ada Lovelace", "Alan Turing"]);
    // The chip offers its option's whole text.
    expect(chipRemovers()[1]!.parentElement!.title).toBe("Ada Lovelace\nada@example.com");

    // Picked again, an option is let go.
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(page.getByRole("option", { name: /Ada Lovelace/ }));
    expect(values().people).toBe("grace,alan");
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  });

  it("removes a chip by its button or Backspace, and empties the value with the last", async () => {
    const { values } = await mount(multiSpec({ people: "ada,alan,grace" }));
    await removeChip("alan");
    expect(values().people).toBe("ada,grace");
    await expect.element(peopleInput()).toHaveFocus();

    await userEvent.keyboard("{Backspace}");
    expect(values().people).toBe("ada");
    await removeChip("ada");
    expect(values().people).toBeNull();
    expect(chips()).toEqual([]);
  });

  it("looks up pre-filled values' titles in one batch, and never shows the list as typed text", async () => {
    const resolveOptions = vi.fn(lookUp);
    // As a pre-fill seeds it: the field's query is its value.
    const { session, values } = await mount(multiSpec({ resolveOptions, people: "ada,ghost,grace" }), { people: "ada,ghost,grace" });
    await expect.poll(chips).toEqual(["Ada Lovelace", "ghost", "Grace Hopper"]);
    expect(resolveOptions.mock.calls).toEqual([[["ada", "ghost", "grace"]]]);
    await expect.element(peopleInput()).toHaveValue("");

    // What a value the lookup did not find shows can still be removed.
    await removeChip("ghost");
    expect(values().people).toBe("ada,grace");
    // Only what has not been looked up or listed is asked for.
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Alan Turing/ })).toBeVisible();
    await act(() => session.store.setValues({ people: "ada,alan,ghost,zed" }));
    await expect.poll(() => resolveOptions.mock.calls).toEqual([[["ada", "ghost", "grace"]], [["zed"]]]);
    expect(chips()).toEqual(["Ada Lovelace", "Alan Turing", "ghost", "zed"]);
  });

  it("shows raw values when the lookup fails, and does not ask again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const resolveOptions = vi.fn(() => Promise.reject(new Error("lookup unavailable")));
    const { values } = await mount(multiSpec({ resolveOptions, people: "ada,grace" }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    // Listing options learns titles, which re-runs the lookup's effect.
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Alan Turing/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(chips()).toEqual(["Ada Lovelace", "Grace Hopper"]);
    expect(resolveOptions).toHaveBeenCalledOnce();

    await removeChip("Ada Lovelace");
    expect(values().people).toBe("grace");
  });

  it("says a failed search in its popup, and holds back neither readiness nor collection", async () => {
    const { readiness, session, values } = await mount(multiSpec({
      loadOptions: () => Promise.reject(new Error("directory offline")),
      people: "ada,grace",
    }));
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("status").filter({ hasText: "directory offline" })).toBeVisible();
    expect(readiness()).toEqual([true]);
    await expect(collectResourceUrl(session)).resolves.toBe("https://example.com/a/ada,grace");

    // The popup covers the chips; dismissed, it leaves them to remove.
    await userEvent.keyboard("{Escape}");
    await removeChip("ada");
    expect(values().people).toBe("grace");
  });

  it("lists only options whose values survive the comma-separated value, each once", async () => {
    const { values } = await mount(multiSpec({
      loadOptions: async () => [
        { value: "a,b", title: "Comma" },
        { value: " padded", title: "Padded" },
        { value: "ada", title: "Ada Lovelace" },
        { value: "ada", title: "Ada again" },
      ],
    }));
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: "Ada Lovelace" })).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(1);
    await userEvent.click(page.getByRole("option", { name: "Ada Lovelace" }));
    expect(values().people).toBe("ada");
  });

  it("withdraws earlier results as soon as the user types, even if they arrive later", async () => {
    const requests = new Map<string, PromiseWithResolvers<ConfiguratorUIOption[]>>();
    const loadOptions = vi.fn((query: string) => {
      const request = deferred<ConfiguratorUIOption[]>();
      requests.set(query, request);
      return request.promise;
    });
    await mount(multiSpec({ loadOptions }));
    await userEvent.click(peopleInput());
    await expect.poll(() => requests.has("")).toBe(true);

    await userEvent.keyboard("gr");
    await act(async () => requests.get("")!.resolve(await people("")));
    expect(page.getByRole("option").elements()).toEqual([]);
    await expect.element(page.getByRole("status").filter({ hasText: "Loading..." })).toBeVisible();

    await expect.poll(() => requests.has("gr")).toBe(true);
    await act(async () => requests.get("gr")!.resolve(await people("gr")));
    await expect.element(page.getByRole("option", { name: /Grace Hopper/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).not.toBeInTheDocument();
  });

  it("closes its popup and lets go of focus when the host asks", async () => {
    const { session } = await mount(multiSpec());
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
    await act(() => session.store.requestPopupClose());
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await expect.element(peopleInput()).not.toHaveFocus();
  });

  it("starts over under a new name: no search, no suggestions, no titles", async () => {
    const resolveOptions = vi.fn(lookUp);
    const { session } = await mount(multiSpec({ resolveOptions, people: "ada" }));
    await expect.poll(chips).toEqual(["Ada Lovelace"]);
    await userEvent.click(peopleInput());
    await userEvent.keyboard("gr");
    await expect.element(page.getByRole("option", { name: /Grace Hopper/ })).toBeVisible();

    await act(() => session.store.setValues({ team: "b" }));
    await expect.element(peopleInput()).toHaveValue("");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    // What one name looked up is not taken as another's.
    await expect.poll(() => resolveOptions.mock.calls).toEqual([[["ada"]], [["ada"]]]);
  });

  it("offers no way to change the selection while disabled", async () => {
    const { values } = await mount(multiSpec({ people: "ada,grace", disabled: true }));
    await expect.element(peopleInput()).toBeDisabled();
    const [remover] = chipRemovers();
    expect(remover!.getAttribute("aria-disabled")).toBe("true");
    // Clicked from script: a pointer would never reach it.
    remover!.click();
    expect(values().people).toBe("ada,grace");
  });

  it("forgets its search while disabled, so it starts blank once enabled again", async () => {
    const { session } = await mount(multiSpec({ people: "ada" }));
    await userEvent.click(peopleInput());
    await userEvent.keyboard("gr");
    await expect.element(page.getByRole("option", { name: /Grace Hopper/ })).toBeVisible();

    await act(() => session.store.setValues({ locked: "yes" }));
    await expect.element(peopleInput()).toBeDisabled();
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await act(() => session.store.setValues({ locked: null }));
    await expect.element(peopleInput()).toBeEnabled();
    await expect.element(peopleInput()).toHaveValue("");
    // What it learned of the chosen people's titles is still true.
    expect(chips()).toEqual(["Ada Lovelace"]);
  });

  it("keeps its chips on Escape, whether or not its popup is open", async () => {
    const { values } = await mount(multiSpec({ people: "ada,grace" }));
    await userEvent.tab();
    await expect.element(peopleInput()).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(values().people).toBe("ada,grace");

    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("listbox")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(values().people).toBe("ada,grace");
    expect(chips()).toEqual(["Ada Lovelace", "Grace Hopper"]);
  });

  it("opens its popup under its input, over chips however many, fitted to what the host shows", async () => {
    const { session } = await mount(multiSpec());
    container!.style.width = "320px";
    const resting = inputBottom();
    const viewportHeight = resting + 12 + 200;
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight }));
    await userEvent.click(peopleInput());
    await expect.poll(popupHeight).toBeCloseTo(200, 0);

    // Rows of chips picks add below the input move neither it nor the popup under the pointer.
    const chipsResting = chipsBottom();
    for (const name of [/Ada Lovelace/, /Alan Turing/, /Grace Hopper/]) {
      await userEvent.click(page.getByRole("option", { name }));
    }
    expect(chipsBottom()).toBeGreaterThan(chipsResting + 10);
    expect(inputBottom()).toBe(resting);
    expect(popupHeight()).toBeCloseTo(200, 0);
    const popupTop = popup().getBoundingClientRect().top;
    expect(popupTop - resting).toBeLessThan(10);
  });

  it("keeps the form and its chips when the lookup throws before it answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const resolveOptions = vi.fn((): Promise<ConfiguratorUIOption[]> => {
      throw new Error("no lookup");
    });
    const { readiness, values } = await mount(multiSpec({ resolveOptions, people: "ada,grace" }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    expect(chips()).toEqual(["ada", "grace"]);
    expect(readiness()).toEqual([true]);
    await removeChip("ada");
    expect(values().people).toBe("grace");
  });

  it("sends no search that was abandoned before it went out", async () => {
    const loadOptions = vi.fn(people);
    const { session } = await mount(multiSpec({ loadOptions }));
    // Dismissed with Escape, and closed by the host.
    for (const abandon of [
      () => userEvent.keyboard("{Escape}"),
      () => act(() => session.store.requestPopupClose()),
    ]) {
      await userEvent.click(peopleInput());
      await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
      await userEvent.keyboard("gr");
      await abandon();
      await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
      // Before the next open, which would cancel it anyway.
      await pastDebounce();
    }
    expect(loadOptions.mock.calls).toEqual([[""], [""]]);
  });

  it("drops its search when the module clears the field, and keeps its chips", async () => {
    const loadOptions = vi.fn(people);
    // As a pre-fill seeds it: the field's query is its value.
    const { session, values } = await mount(multiSpec({ loadOptions, people: "ada,grace" }),
      { people: "ada,grace", "people:a": "ada,grace" });
    await expect.element(peopleInput()).toHaveValue("");
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Alan Turing/ })).toBeVisible();
    await userEvent.keyboard("al");

    await act(() => session.store.clearFields("people:a"));
    await expect.element(peopleInput()).toHaveValue("");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await pastDebounce();
    expect(loadOptions.mock.calls).toEqual([[""]]);
    expect(values().people).toBe("ada,grace");
    expect(chips()).toEqual(["Ada Lovelace", "Grace Hopper"]);
  });

  it.each([
    ["", { value: "ada", title: "Ada King", subtitle: "Countess of Lovelace" }, { value: "ada", title: "Ada Lovelace" }],
    [", even a bare one over details", { value: "ada", title: "Ada King" }, { value: "ada", title: "Ada Lovelace", subtitle: "Mathematician" }],
  ])("keeps a title a search listed over a lookup that answers later%s", async (_, listed, lookedUp) => {
    const lookup = deferred<ConfiguratorUIOption[]>();
    const resolveOptions = vi.fn(() => lookup.promise);
    await mount(multiSpec({ resolveOptions, loadOptions: async () => [listed], people: "ada" }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Ada King/ })).toBeVisible();
    await expect.poll(chips).toEqual(["Ada King"]);

    await act(async () => lookup.resolve([lookedUp]));
    expect(chips()).toEqual(["Ada King"]);
  });

  it.each([
    ["nothing else", { value: "222", title: "222" }],
    ["a detail", { value: "222", title: "222", subtitle: "alice@example.com" }],
    // Its title is clipped to what can be shown; the value is not.
    ["more than can be shown", { value: "2".repeat(MAX_TEXT_LENGTH + 20), title: "2".repeat(MAX_TEXT_LENGTH + 20) }],
    // Clipped just after a space, then trimmed: its title still shows only the value.
    ["more than can be shown, clipped at a space", {
      value: `${"2".repeat(MAX_TEXT_LENGTH - 1)} 22222`,
      title: `${"2".repeat(MAX_TEXT_LENGTH - 1)} 22222`,
    }],
  ])("takes a looked-up title over a search that listed only the value and %s, and keeps it", async (_, row) => {
    const lookup = deferred<ConfiguratorUIOption[]>();
    const resolveOptions = vi.fn(() => lookup.promise);
    const loadOptions = vi.fn(async () => [row]);
    await mount(multiSpec({ resolveOptions, loadOptions, people: row.value }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /222/ })).toBeVisible();

    await act(async () => lookup.resolve([{ value: row.value, title: "Alice", subtitle: "alice@example.com" }]));
    await expect.poll(chips).toEqual(["Alice"]);

    await userEvent.keyboard("2");
    await expect.poll(() => loadOptions).toHaveBeenLastCalledWith("2");
    await expect.element(page.getByRole("option", { name: /222/ })).toBeVisible();
    expect(chips()).toEqual(["Alice"]);
  });

  it("shows an unresolved value safely, and keeps it exact", async () => {
    const long = "x".repeat(MAX_TEXT_LENGTH + 60);
    const { values } = await mount(multiSpec({ people: `\u202eabc,${long},\u0001\u0002` }));
    expect(chips()).toEqual(["abc", "x".repeat(MAX_TEXT_LENGTH), "Selected item"]);
    await removeChip("abc");
    expect(values().people).toBe(`${long},\u0001\u0002`);
  });

  it("tells apart chips with the same title, by what else it knows of each", async () => {
    const { values } = await mount(multiSpec({
      loadOptions: async () => [
        { value: "alex-1", title: "Alex Lee", subtitle: "Design" },
        { value: "alex-2", title: "Alex Lee", subtitle: "Sales" },
        { value: "alexis", title: "Alexis Park" },
      ],
    }));
    await userEvent.click(peopleInput());
    await userEvent.click(page.getByRole("option", { name: /Design/ }));
    // Alone, too: its namesake was listed beside it.
    await expect.poll(chips).toEqual(["Alex Lee (Design)"]);
    await userEvent.click(page.getByRole("option", { name: /Sales/ }));
    await userEvent.click(page.getByRole("option", { name: /Alexis Park/ }));
    expect(chips()).toEqual(["Alex Lee (Design)", "Alex Lee (Sales)", "Alexis Park"]);
    expect(chipRemovers().map(remover => remover.parentElement!.textContent))
      .toEqual(["Alex Lee (Design)", "Alex Lee (Sales)", "Alexis Park"]);

    await userEvent.keyboard("{Escape}");
    await removeChip("Alex Lee (Design)");
    expect(values().people).toBe("alex-2,alexis");
    expect(chips()).toEqual(["Alex Lee (Sales)", "Alexis Park"]);
  });

  it.each<[string, Omit<ConfiguratorUIOption, "title">[], string[]]>([
    ["ids", [{ value: "sam.team-a@example.com" }, { value: "sam.team-b@example.com" }],
      ["sam.team-a@example.com", "sam.team-b@example.com"]],
    ["meta", [{ value: "1", subtitle: "Ops", meta: "London" }, { value: "2", subtitle: "Ops", meta: "Austin" }],
      ["London", "Austin"]],
    // By whichever detail tells it alone from the others, the first and third would both show "X".
    ["meta, where one's is another's subtitle", [
      { value: "1", subtitle: "Team", meta: "X" },
      { value: "2", subtitle: "Team", meta: "Y" },
      { value: "3", subtitle: "X", meta: "Z" },
    ], ["X", "Y", "Z"]],
    ["ids, where one's subtitle is another's meta", [{ value: "sam-1", subtitle: "Ops" }, { value: "sam-2", meta: "Ops" }],
      ["sam-1", "sam-2"]],
  ])("tells whichever one namesake is chosen from the others listed, by their %s", async (_, namesakes, details) => {
    await mount(multiSpec({ loadOptions: async () => namesakes.map(namesake => ({ ...namesake, title: "Sam Roe" })) }));
    await userEvent.click(peopleInput());
    for (const [index, detail] of details.entries()) {
      const option = page.getByRole("option", { name: /Sam Roe/ }).nth(index);
      await userEvent.click(option);
      expect(chips()).toEqual([`Sam Roe (${detail})`]);
      const chip = chipRemovers()[0]!.parentElement!;
      expect(chip.textContent).toBe(`Sam Roe (${detail})`);
      expect(chip.title.split("\n")).toContain(detail);
      // Let go again.
      await userEvent.click(option);
      expect(chips()).toEqual([]);
    }
  });

  it("tells apart chips whose subtitles match too, by whatever else differs, also in their tooltips", async () => {
    const { values } = await mount(multiSpec({
      loadOptions: async () => [
        { value: "alex-1", title: "Alex Lee", subtitle: "Engineering", meta: "London" },
        { value: "alex-2", title: "Alex Lee", subtitle: "Engineering", meta: "Austin" },
        { value: "sam-1", title: "Sam Roe", subtitle: "Engineering" },
        { value: "sam-2", title: "Sam Roe", subtitle: "Engineering" },
      ],
    }));
    await userEvent.click(peopleInput());
    await userEvent.click(page.getByRole("option", { name: /London/ }));
    await userEvent.click(page.getByRole("option", { name: /Austin/ }));
    await userEvent.click(page.getByRole("option", { name: /Sam Roe/ }).nth(0));
    await userEvent.click(page.getByRole("option", { name: /Sam Roe/ }).nth(1));
    await userEvent.keyboard("{Escape}");
    expect(chips()).toEqual(["Alex Lee (London)", "Alex Lee (Austin)", "Sam Roe (sam-1)", "Sam Roe (sam-2)"]);
    expect(chipRemovers().map(remover => remover.parentElement!.title)).toEqual([
      "Alex Lee\nEngineering\nLondon",
      "Alex Lee\nEngineering\nAustin",
      "Sam Roe\nEngineering\nsam-1",
      "Sam Roe\nEngineering\nsam-2",
    ]);

    await removeChip("Alex Lee (Austin)");
    expect(values().people).toBe("alex-1,sam-1,sam-2");
  });

  it.each([
    ["above it grows and pushes it down", false],
    // Neither the field nor the form changes size.
    ["around it moves it down without resizing", true],
  ])("fits its popup again when the form %s", async (_, moved) => {
    const { session } = await mount({
      initial: { above: null, people: null },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => {
        const notice = <p style={{ height: 60, margin: 0 }}>Everyone here can prompt this gadget.</p>;
        return (
          <div>
            {values.above ? notice : null}
            <Field label="People">
              <MultiAutocomplete name="people" value={values.people} placeholder="Search people..."
                loadOptions={people} onChange={next => setValues({ people: next })} />
            </Field>
            {moved && !values.above ? notice : null}
          </div>
        );
      },
    });
    const resting = inputBottom();
    const viewportHeight = resting + 12 + 200;
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight }));
    await userEvent.click(peopleInput());
    await expect.poll(popupHeight).toBeCloseTo(200, 0);

    // The field itself keeps its size; only where it is changes.
    await act(() => session.store.setValues({ above: "yes" }));
    expect(inputBottom()).toBeCloseTo(resting + 60, 0);
    await expect.poll(popupHeight).toBeCloseTo(140, 0);
  });

  it("fits its popup again when text swapped in place around it moves it down", async () => {
    const [short, long] = ["One line.", "Three\nlines\nhere."];
    const { session } = await mount({
      initial: { swapped: null, people: null },
      resourceUrl: () => "https://example.com/",
      // The same text nodes, given new text: neither the field nor the form changes size.
      render: ({ values, setValues }) => (
        <div style={{ whiteSpace: "pre-line" }}>
          <p style={{ margin: 0 }}>{values.swapped ? long : short}</p>
          <Field label="People">
            <MultiAutocomplete name="people" value={values.people} placeholder="Search people..."
              loadOptions={people} onChange={next => setValues({ people: next })} />
          </Field>
          <p style={{ margin: 0 }}>{values.swapped ? short : long}</p>
        </div>
      ),
    });
    const resting = inputBottom();
    const viewportHeight = resting + 12 + 200;
    await act(() => session.store.setViewport({ iframeTop: 0, viewportHeight }));
    await userEvent.click(peopleInput());
    await expect.poll(popupHeight).toBeCloseTo(200, 0);

    await act(() => session.store.setValues({ swapped: "yes" }));
    expect(inputBottom()).toBeGreaterThan(resting + 20);
    await expect.poll(popupHeight).toBeCloseTo(viewportHeight - inputBottom() - 12, 0);
  });

  it("lists no option whose title is empty or blank, and takes one with spaces at its edges or doubled for the title it shows", async () => {
    await mount(multiSpec({
      loadOptions: async () => [
        { value: "empty", title: "" },
        // Before a named row with its value, which it does not take the place of.
        { value: "ada", title: "   " },
        { value: "ada", title: "Ada Lovelace" },
        { value: "search_issues", title: "   " },
        { value: "alex-1", title: "Alex Lee", subtitle: "Design" },
        { value: "alex-2", title: "Alex Lee ", subtitle: "Sales" },
        // Shown as "Alex Lee" too: HTML collapses the run of spaces.
        { value: "alex-3", title: "Alex  Lee", subtitle: "Ops" },
      ],
      // Chosen already, it still shows, by its value.
      people: "search_issues",
    }));
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Ops/ })).toBeVisible();
    expect(page.getByRole("option").elements().map(option => option.textContent))
      .toEqual(["Ada Lovelace", "Alex LeeDesign", "Alex LeeSales", "Alex  LeeOps"]);
    for (const name of [/Design/, /Sales/, /Ops/]) await userEvent.click(page.getByRole("option", { name }));
    expect(chips()).toEqual(["search_issues", "Alex Lee (Design)", "Alex Lee (Sales)", "Alex  Lee (Ops)"]);
  });

  it("tells namesake chips apart by a detail that shows, passing over a blank one or one that shows the same", async () => {
    await mount(multiSpec({
      loadOptions: async () => [
        { value: "alex-1", title: "Alex Lee", subtitle: "   ", meta: "Design" },
        { value: "alex-2", title: "Alex Lee", subtitle: "    ", meta: "Sales" },
        // Shown as "Team A" both: HTML collapses the run of spaces.
        { value: "sam-1", title: "Sam Roe", subtitle: "Team A", meta: "Ops" },
        { value: "sam-2", title: "Sam Roe", subtitle: "Team  A", meta: "QA" },
      ],
    }));
    await userEvent.click(peopleInput());
    for (const name of [/Design/, /Sales/, /Ops/, /QA/]) await userEvent.click(page.getByRole("option", { name }));
    // Named so by their remove buttons, and shown so.
    const named = ["Alex Lee (Design)", "Alex Lee (Sales)", "Sam Roe (Ops)", "Sam Roe (QA)"];
    expect(chips()).toEqual(named);
    expect(chipRemovers().map(remover => remover.previousElementSibling!.textContent)).toEqual(named);
  });

  it("tells rows that would read the same apart before one is picked, and keeps the option as listed", async () => {
    await mount(multiSpec({
      loadOptions: async () => [
        { value: "sam1@example.com", title: "Sam Roe" },
        { value: "sam2@example.com", title: "Sam Roe" },
        // Read alike, though one has it in its subtitle and the other in its meta.
        { value: "alex-1", title: "Alex Lee", subtitle: "Ops" },
        { value: "alex-2", title: "Alex Lee", meta: "Ops" },
        // By its id alone, the first would read as the third does, and numbered first, as the fourth.
        { value: "ops", title: "Kim Park" },
        { value: "kim-2", title: "Kim Park" },
        { value: "kim-3", title: "Kim Park", meta: "ops" },
        { value: "kim-4", title: "Kim Park", meta: "ops #1" },
        { value: "ada", title: "Ada Lovelace" },
      ],
    }));
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: /Ada/ })).toBeVisible();
    expect(page.getByRole("option").elements().map(option => option.textContent)).toEqual([
      "Sam Roesam1@example.com", "Sam Roesam2@example.com", "Alex LeeOpsalex-1", "Alex Leealex-2, Ops",
      "Kim Parkops #2", "Kim Parkkim-2", "Kim Parkops", "Kim Parkops #1", "Ada Lovelace",
    ]);
    await userEvent.click(page.getByRole("option", { name: /sam1/ }));
    expect(chips()).toEqual(["Sam Roe (sam1@example.com)"]);
    // Once each: the option was kept as listed, without what its row added.
    expect(chipRemovers()[0]!.parentElement!.title).toBe("Sam Roe\nsam1@example.com");
  });

  it("withdraws what it lists as an IME starts composing, and searches for what it commits, or had", async () => {
    const loadOptions = vi.fn(people);
    await mount(multiSpec({ loadOptions }));
    await userEvent.click(peopleInput());
    await userEvent.keyboard("gr");
    await expect.element(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    // Dismissed, which empties its text, and composed into, which Base UI opens it on, it does not
    // list what it found for "gr".
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await compose("\u3042");
    await expect.element(page.getByText("Loading...")).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(0);
    // However long it pauses, it searches only for what is committed, once.
    await pastDebounce();
    expect(loadOptions.mock.calls).toEqual([[""], ["gr"]]);
    await commit("\u3042");
    await expect.element(page.getByText("No matches.")).toBeVisible();
    await pastDebounce();
    expect(loadOptions.mock.calls).toEqual([[""], ["gr"], ["\u3042"]]);

    // Open already, and composing nothing in the end, it searches for the text as it was.
    await userEvent.keyboard("{Backspace}gr");
    await expect.element(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    await compose("\u3044");
    await expect.element(page.getByText("Loading...")).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(0);
    await compose("");
    await expect.element(page.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
    expect(loadOptions).toHaveBeenLastCalledWith("gr");
  });

  it("neither searches for nor keeps what an IME was composing as its popup closed", async () => {
    const loadOptions = vi.fn(people);
    const { session } = await mount(multiSpec({ loadOptions }));
    // Closed by the host, and by a press elsewhere in the form.
    for (const leave of [
      () => act(() => session.store.requestPopupClose()),
      () => userEvent.click(document.body, { position: { x: 1, y: 300 } }),
    ]) {
      loadOptions.mockClear();
      await userEvent.click(peopleInput());
      await expect.element(page.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
      await compose("\u3042");
      await expect.element(page.getByText("Loading...")).toBeVisible();
      await leave();
      await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
      await pastDebounce();
      expect(loadOptions.mock.calls).toEqual([[""]]);
      await expect.element(peopleInput()).toHaveValue("");
    }
  });

  it("sends two searches at a time, so one that stalls holds up none, and of those typed meanwhile, only the last", async () => {
    const answers = new Map<string, PromiseWithResolvers<ConfiguratorUIOption[]>>();
    const loadOptions = vi.fn((query: string) => {
      answers.set(query, deferred<ConfiguratorUIOption[]>());
      return answers.get(query)!.promise;
    });
    await mount(multiSpec({ loadOptions }));
    // The search on opening is never answered.
    await userEvent.click(peopleInput());
    await userEvent.keyboard("a");
    await expect.poll(() => loadOptions.mock.calls).toEqual([[""], ["a"]]);
    answers.get("a")!.resolve([{ value: "alan", title: "Alan Turing" }]);
    await expect.element(page.getByRole("option", { name: "Alan Turing" })).toBeVisible();

    for (const key of "dal") {
      await userEvent.keyboard(key);
      await pastDebounce();
    }
    expect(loadOptions.mock.calls).toEqual([[""], ["a"], ["ad"]]);
    answers.get("ad")!.resolve(titled(["early"]));
    await expect.poll(() => loadOptions.mock.calls).toEqual([[""], ["a"], ["ad"], ["adal"]]);
    // Meanwhile, the answer to what was asked before is not listed.
    expect(page.getByRole("option").elements()).toHaveLength(0);
    answers.get("adal")!.resolve([{ value: "ada", title: "Ada Lovelace" }]);
    await expect.element(page.getByRole("option", { name: "Ada Lovelace" })).toBeVisible();
  });

  it("takes a search's details in their new places, even with the same text", async () => {
    await mount(multiSpec({
      loadOptions: async query => query
        ? [{ value: "alex-2", title: "Alex Lee", subtitle: "Austin" }]
        : [
          { value: "alex-1", title: "Alex Lee", subtitle: "Design", meta: "London" },
          { value: "alex-2", title: "Alex Lee", meta: "Austin" },
        ],
    }));
    await userEvent.click(peopleInput());
    await userEvent.click(page.getByRole("option", { name: /London/ }));
    await userEvent.click(page.getByRole("option", { name: /Austin/ }));
    expect(chips()).toEqual(["Alex Lee (London)", "Alex Lee (Austin)"]);

    // Both have a subtitle now, which tells them apart before their places do.
    await userEvent.keyboard("aus");
    await expect.poll(chips).toEqual(["Alex Lee (Design)", "Alex Lee (Austin)"]);
  });

  it("takes a lookup's details over a search's bare titles, and keeps them when it lists those again", async () => {
    const lookup = deferred<ConfiguratorUIOption[]>();
    await mount(multiSpec({
      resolveOptions: () => lookup.promise,
      loadOptions: async () => [{ value: "alex-1", title: "Alex Lee" }, { value: "alex-2", title: "Alex Lee" }],
      people: "alex-1,alex-2",
    }));
    await userEvent.click(peopleInput());
    await expect.poll(chips).toEqual(["Alex Lee (alex-1)", "Alex Lee (alex-2)"]);

    await act(async () => lookup.resolve([
      { value: "alex-1", title: "Alex Lee", subtitle: "Engineering" },
      { value: "alex-2", title: "Alex Lee", subtitle: "Support" },
    ]));
    await expect.poll(chips).toEqual(["Alex Lee (Engineering)", "Alex Lee (Support)"]);
    // Withdrawn as soon as it is typed, so a listed option is the new search's.
    await userEvent.keyboard("al");
    await expect.element(page.getByRole("option").first()).toBeVisible();
    expect(chips()).toEqual(["Alex Lee (Engineering)", "Alex Lee (Support)"]);
  });

  it("withdraws a search due just as the module clears the field, before passive effects run", async () => {
    const loadOptions = vi.fn(people);
    const { session } = await mount(multiSpec({ loadOptions }));
    const field = peopleInput().element() as HTMLInputElement;
    // The debounce, and Preact's wait for a frame before passive effects, run on fake time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "al");
      field.dispatchEvent(new InputEvent("input", { bubbles: true }));
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);
      // Outside act: the field commits in a microtask, and its passive effects wait for a frame.
      session.store.clearFields("people:a");
      for (let turn = 0; turn < 5; turn++) await Promise.resolve();
      vi.advanceTimersByTime(1);
    } finally {
      vi.useRealTimers();
    }
    await expect.element(peopleInput()).toHaveValue("");
    await pastDebounce();
    expect(loadOptions).not.toHaveBeenCalledWith("al");
  });

  it("adds the id that tells apart chips to their tooltips, even where the title holds it", async () => {
    const title = "Q1 2025 / 2026 releases, with every team's milestones and launch dates";
    await mount(multiSpec({
      resolveOptions: async () => [{ value: "2025", title }, { value: "2026", title }],
      people: "2025,2026",
    }));
    await expect.poll(chips).toEqual([`${title} (2025)`, `${title} (2026)`]);
    expect(chipRemovers().map(remover => remover.parentElement!.title)).toEqual([`${title}\n2025`, `${title}\n2026`]);
  });

  it("looks up a large selection a batch at a time, each no larger than an answer may be", async () => {
    const { ids, firstBatch, resolveOptions } = overfullLookup();
    await mount(multiSpec({ resolveOptions, people: ids.join(",") }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    expect(resolveOptions.mock.calls[0]![0]).toEqual(ids.slice(0, MAX_OPTIONS));
    // The next waits for this one.
    await pastDebounce();
    expect(resolveOptions).toHaveBeenCalledTimes(1);

    await act(async () => firstBatch.resolve(titled(ids.slice(0, MAX_OPTIONS))));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(2);
    expect(resolveOptions.mock.calls[1]![0]).toEqual([ids[MAX_OPTIONS]]);
    await expect.poll(() => chips().at(-1)).toBe(`Person id-${MAX_OPTIONS}`);
    expect(chips()[0]).toBe("Person id-0");
  });

  it("has one lookup out at a time, and leaves unasked what comes up while it has none", async () => {
    const { ids, firstBatch, resolveOptions } = overfullLookup();
    const { session } = await mount({
      initial: { lookup: "on", people: ids.join(",") },
      resourceUrl: () => "https://example.com/",
      render: ({ values, setValues }) => (
        <Field label="People">
          <MultiAutocomplete name="people" value={values.people} placeholder="Search people..." loadOptions={people}
            resolveOptions={values.lookup ? resolveOptions : undefined} onChange={next => setValues({ people: next })} />
        </Field>
      ),
    });
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    expect(resolveOptions.mock.calls[0]![0]).toEqual(ids.slice(0, MAX_OPTIONS));
    // Chosen while the first batch is out: it waits for that one.
    await act(() => session.store.setValues({ people: [...ids, "id-new"].join(",") }));
    await pastDebounce();
    expect(resolveOptions).toHaveBeenCalledTimes(1);

    // Withdrawn before the first batch answers: nothing more is asked, nor taken as asked.
    await act(() => session.store.setValues({ lookup: null }));
    await act(async () => firstBatch.resolve(titled(ids.slice(0, MAX_OPTIONS))));
    await expect.poll(() => chips()[0]).toBe("Person id-0");
    await pastDebounce();
    expect(resolveOptions).toHaveBeenCalledTimes(1);
    expect(chips().slice(-2)).toEqual([`id-${MAX_OPTIONS}`, "id-new"]);

    await act(() => session.store.setValues({ lookup: "on" }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(2);
    expect(resolveOptions.mock.calls[1]![0]).toEqual([ids[MAX_OPTIONS], "id-new"]);
    await expect.poll(() => chips().slice(-2)).toEqual([`Person id-${MAX_OPTIONS}`, "Person id-new"]);
  });

  it("still looks up a pre-filled value that a search listed by its value alone while it waited", async () => {
    const { ids, firstBatch, resolveOptions } = overfullLookup();
    const last = ids[MAX_OPTIONS]!;
    await mount(multiSpec({ resolveOptions, loadOptions: async () => [{ value: last, title: last }], people: ids.join(",") }));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(1);
    await userEvent.click(peopleInput());
    await expect.element(page.getByRole("option", { name: last })).toBeVisible();

    await act(async () => firstBatch.resolve(titled(ids.slice(0, MAX_OPTIONS))));
    await expect.poll(() => resolveOptions.mock.calls.length).toBe(2);
    expect(resolveOptions.mock.calls[1]![0]).toEqual([last]);
    await expect.poll(() => chips().at(-1)).toBe(`Person ${last}`);
  });
});

describe("Button", () => {
  const buttonSpec: Spec = {
    initial: { clicks: "0", started: null, finished: null },
    resourceUrl: () => "https://example.com/",
    render: ({ values, setValues }) => (
      <div>
        <Button onClick={() => setValues({ clicks: String(Number(values.clicks) + 1) })}>Count</Button>
        <Button variant="secondary" disabled onClick={() => setValues({ clicks: "disabled" })}>Use the copy</Button>
        <Button disabled={Boolean(values.started)} onClick={() => setValues({ started: "yes" })}>Start</Button>
        {values.finished ? null : <Button variant="secondary" onClick={() => setValues({ finished: "yes" })}>Finish</Button>}
        <p>{`Clicks: ${values.clicks}`}</p>
      </div>
    ),
  };
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  it("ignores activation while disabled, and stays focusable", async () => {
    await mount(buttonSpec);
    await userEvent.click(button("Count"));
    await userEvent.tab();
    await expect.element(button("Use the copy")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Clicks: 1")).toBeVisible();
  });

  it("keeps focus on a Button that disables itself", async () => {
    await mount(buttonSpec);
    await userEvent.click(button("Start"));
    await expect.element(button("Start")).toHaveAttribute("aria-disabled", "true");
    await expect.element(button("Start")).toHaveFocus();
  });

  it("hands focus to the first control left when the focused Button leaves the form", async () => {
    await mount(buttonSpec);
    await userEvent.click(button("Finish"));
    await expect.element(button("Finish")).not.toBeInTheDocument();
    await expect.element(button("Count")).toHaveFocus();
  });

  it("hands focus on from a Button that leaves the form when clicked before the first effects ran", async () => {
    const session = createSession(
      { spec: buttonSpec, ui: null, store: createConfiguratorStore(buttonSpec.initial), ensureResources: vi.fn() },
      () => {});
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    // Outside act, which would run the effects at once.
    root.render(<ConfiguratorRoot session={session} />);
    const finish = button("Finish").element() as HTMLElement;
    finish.focus();
    finish.click();
    await expect.element(button("Count")).toHaveFocus();
  });
});

describe("HierarchyPicker", () => {
  it("leaves the focus a navigation lost to the picker, which takes it into the next listing", async () => {
    const tree: Record<string, ConfiguratorUIHierarchyItem[]> = {
      drive: [{ id: "reports", title: "Reports", kind: "container" }],
      reports: [{ id: "q1", title: "Q1.pdf", kind: "leaf" }],
    };
    const { values } = await mount({
      initial: { target: null },
      resourceUrl: () => "https://example.com/",
      render: ({ values: { target = null }, setValues }) => (
        <HierarchyPicker
          name="target"
          value={target}
          root={{ id: "drive", title: "My Drive", selectable: true }}
          loadItems={async ({ parentId }) => ({ items: tree[parentId] ?? [] })}
          onChange={next => setValues({ target: next })}
        />
      ),
    });
    const option = (name: string) => page.getByRole("option", { name, exact: false });

    await userEvent.click(option("Reports"));
    await userEvent.click(option("Q1.pdf"));
    // Going up lets go of the choice, which renders the whole form without the focused row.
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(option("Reports")).toHaveFocus();
    expect(values().target).toBeNull();
  });

  const q1: ConfiguratorUIHierarchyItem = {
    id: "q1", title: "Q1.pdf", kind: "leaf", path: [{ id: "reports", title: "Reports" }],
  };

  /** A module whose picker opens on `q1`, pre-filled, and that is ready whenever it holds a value. */
  const prefilledPicker = (source: Pick<HierarchyPickerProps, "loadItem" | "loadItems">): Spec => ({
    initial: { target: "q1" },
    isReady: ({ values }) => Boolean(values.target),
    resourceUrl: ({ values }) => `https://example.com/${values.target}`,
    render: ({ values: { target = null }, setValues }) => (
      <HierarchyPicker
        {...source}
        name="target"
        value={target}
        root={{ id: "drive", title: "My Drive" }}
        onChange={next => setValues({ target: next })}
      />
    ),
  });

  it("withholds readiness and collection until a pre-filled value is shown", async () => {
    const lookup = deferred<ConfiguratorUIHierarchyItem | null>();
    const listing = deferred<ConfiguratorUIHierarchyPage>();
    const { session, readiness } = await mount(prefilledPicker({
      loadItem: () => lookup.promise,
      loadItems: () => listing.promise,
    }));

    expect(readiness()).toEqual([false]);
    await expect(collectResourceUrl(session)).rejects.toThrow(/not showing its choice/i);
    // Found, but not yet in view: its folder is still listing.
    await act(() => lookup.resolve(q1));
    await expect.element(page.getByRole("listbox", { name: "Reports" })).toBeInTheDocument();
    await expect(collectResourceUrl(session)).rejects.toThrow(/not showing its choice/i);
    await act(() => listing.resolve({ items: [q1] }));
    await expect.poll(readiness).toEqual([false, true]);
    await expect(collectResourceUrl(session)).resolves.toBe("https://example.com/q1");
  });

  it("keeps withholding a pre-filled value whose folder fails to list", async () => {
    const { session, readiness } = await mount(prefilledPicker({
      loadItem: async () => q1,
      loadItems: async () => { throw new Error("Drive is down."); },
    }));

    await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(readiness()).toEqual([false]);
    await expect(collectResourceUrl(session)).rejects.toThrow(/not showing its choice/i);
  });
});

describe("Notice", () => {
  it("announces the last info notice through one live region, once per change", async () => {
    const { session } = await mount({
      initial: { step: null, unrelated: null, failure: null },
      resourceUrl: () => "https://example.com/",
      render: ({ values }) => (
        <div>
          <Notice>Connecting makes a copy.</Notice>
          {values.step === "converting" ? <Notice>Making the copy…</Notice> : null}
          {values.failure ? <Notice tone="error">{values.failure}</Notice> : null}
        </div>
      ),
    });
    const status = page.getByRole("status");
    await expect.element(status).toHaveAttribute("aria-live", "polite");
    await expect.element(status).toHaveTextContent("Connecting makes a copy.");
    const region = status.element();
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver(records => mutations.push(...records));
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    try {
      await act(() => session.store.setValues({ unrelated: "changed" }));
      expect(mutations).toEqual([]);

      await act(() => session.store.setValues({ step: "converting" }));
      await expect.element(status).toHaveTextContent("Making the copy…");
      expect(status.element()).toBe(region);
      expect(mutations).not.toEqual([]);

      await act(() => session.store.setValues({ step: null, failure: "The user closed the pop-up." }));
      await expect.element(status).toHaveTextContent("Connecting makes a copy.");
      await expect.element(page.getByRole("alert")).toHaveTextContent("The user closed the pop-up.");
    } finally {
      observer.disconnect();
    }
  });

  it("carries one action, which disabled keeps focus and ignores clicks, and announces only the message", async () => {
    const onClick = vi.fn();
    const { session } = await mount({
      initial: { busy: null, failure: null },
      resourceUrl: () => "https://example.com/",
      render: ({ values }) => (
        <div>
          <Notice action={{ label: "Allow access", onClick, disabled: values.busy === "yes" }}>
            Listing needs one more permission.
          </Notice>
          {values.failure ? <Notice tone="error" action={{ label: "Try again", onClick }}>{values.failure}</Notice> : null}
        </div>
      ),
    });
    const allow = page.getByRole("button", { name: "Allow access" });

    await userEvent.click(allow);
    expect(onClick).toHaveBeenCalledOnce();
    await act(() => session.store.setValues({ busy: "yes" }));
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    await expect.element(allow).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledOnce();
    await expect.element(page.getByRole("status")).toHaveTextContent("Listing needs one more permission.");
    expect(page.getByRole("status").element().textContent).not.toContain("Allow access");

    await act(() => session.store.setValues({ failure: "The pop-up was blocked." }));
    await expect.element(page.getByRole("alert")).toHaveTextContent("The pop-up was blocked.");
    expect(page.getByRole("alert").element().textContent).not.toContain("Try again");
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});
