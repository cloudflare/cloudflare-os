// The generated frame as the Workshop hosts it: built by `build/`, loaded into a sandboxed `srcdoc`
// iframe in Chromium, and driven over the real Cap'n Web session. What the component suites cannot
// see: that the bundle runs on preact/compat at all, that its content security policy admits exactly
// the scripts the build wrote, and that the host protocol (handshake, readiness, sizing, collection,
// error reports) still holds.
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type Browser, type Frame, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configuratorHtml } from "./html.ts";
import { transpileConfiguratorModule } from "./module.ts";
import { buildConfiguratorRuntime, type ConfiguratorRuntime } from "./runtime.ts";

const sourceBase = "app:///gatekeeper/test/configurator";
const LONG_FOLDER = "Foo Bar Baz Qux - The Very Long Quux Corge Grault Garply Waldo Fred Plugh Xyzzy Thud, " +
  "Wibble Wobble Wubble Flob";

const FOLDER_PICKER = `
import { Autocomplete, Field, Section, h } from "@gadgets/configurator-ui";
export default {
  initial: { folderId: null },
  isReady: ({ values }) => Boolean(values.folderId),
  resourceUrl: ({ values }) => "https://files.example.com/folders/" + values.folderId,
  render: ({ values, setValues, ui }) => (
    <Section title="Folder">
      <Field label="Folder">
        <Autocomplete name="folderId" value={values.folderId} placeholder="Search folders..."
          loadOptions={query => ui.searchFolders(query)} onChange={folderId => setValues({ folderId })} />
      </Field>
    </Section>
  ),
};
`;

const FAILING_RENDER = `
import { h } from "@gadgets/configurator-ui";
export default { initial: {}, resourceUrl: () => "", render() { throw new Error("render failure"); } };
`;

const ACCESS_REQUEST = `
import { Button, Notice, Section, h } from "@gadgets/configurator-ui";
export default {
  initial: { answer: null, failure: null },
  resourceUrl: () => "https://example.com/",
  render: ({ values, setValues, ensureResources }) => {
    const request = pattern => ensureResources([pattern]).then(
      answer => setValues({ answer: String(answer) }),
      error => setValues({ failure: error.message }));
    return (
      <Section>
        <Button onClick={() => request("https://example.com/grant")}>Convert</Button>
        <Button variant="secondary" onClick={() => request("https://example.com/refused")}>Refused</Button>
        <Notice>{values.answer === null ? "Waiting" : "Granted: " + values.answer}</Notice>
        {values.failure ? <Notice tone="error">{values.failure}</Notice> : null}
      </Section>
    );
  },
};
`;

const ACCEPTED_TYPES = `
import { h } from "@gadgets/configurator-ui";
export default {
  initial: {},
  isReady: ({ acceptedResourceUrlPatterns }) => (acceptedResourceUrlPatterns?.length ?? 1) === 1,
  resourceUrl: ({ acceptedResourceUrlPatterns }) => acceptedResourceUrlPatterns?.[0] ?? "https://files.example.com/any",
  render: ({ acceptedResourceUrlPatterns }) => <p>Accepts {acceptedResourceUrlPatterns?.join(", ") ?? "any type"}</p>,
};
`;
/** Built once per variant, as the build script builds it once per run. */
const runtimes = new Map<boolean, Promise<ConfiguratorRuntime>>();

const frameHtml = async (source: string, frontendReporting: boolean) => {
  if (!runtimes.has(frontendReporting)) {
    runtimes.set(frontendReporting,
      buildConfiguratorRuntime({ frontendReporting, sourceUrl: `${sourceBase}/runtime.js` }));
  }
  const runtime = await runtimes.get(frontendReporting)!;
  const module = transpileConfiguratorModule(source, { fileName: "test-ui.tsx", sourceBase, frontendReporting });
  return configuratorHtml(runtime, module);
};

const HIERARCHY_PICKER = `
import { Field, HierarchyPicker, Section, h } from "@gadgets/configurator-ui";
const items = ["Reports", "Budgets", "Planning", "Archive"].map(title => ({ id: title, title, kind: "container" }));
export default {
  initial: { target: null },
  resourceUrl: ({ values }) => "https://files.example.com/folders/" + values.target,
  render: ({ values, setValues }) => (
    <Section>
      <Field label="What to connect">
        <HierarchyPicker name="target" value={values.target} root={{ id: "root", title: "Drive" }}
          loadItems={async ({ query }) => ({ items: items.filter(item => item.title.toLowerCase().includes(query.toLowerCase())) })}
          onChange={target => setValues({ target })} searchPlaceholder="Search Drive, or paste a link" />
      </Field>
    </Section>
  ),
};
`;

const PEOPLE_PICKER = `
import { Field, MultiAutocomplete, Section, h } from "@gadgets/configurator-ui";
export default {
  initial: { people: null },
  isReady: ({ values }) => Boolean(values.people),
  resourceUrl: ({ values }) => "https://chat.example.com/people/" + values.people,
  render: ({ values, setValues, ui }) => (
    <Section title="People">
      <Field label="People">
        <MultiAutocomplete name="people" value={values.people} placeholder="Search people..."
          loadOptions={query => ui.searchPeople(query)} resolveOptions={ids => ui.resolvePeople(ids)}
          onChange={people => setValues({ people })} />
      </Field>
    </Section>
  ),
};
`;

/** What {@link HOST_SCRIPT} leaves on the host page's global object for the test to read. */
type HostGlobals = {
  events: unknown[][];
  frameStub: { collectResourceUrl(): Promise<string> };
};

/** The Workshop's side, reduced to what the frame sees: `ResourceConfiguratorHost` and a gatekeeper. */
const HOST_SCRIPT = `
import { RpcTarget, newMessagePortRpcSession } from "capnweb";
const folders = ["Projects", "Proposals", "Personal", ${JSON.stringify(LONG_FOLDER)}];
const people = ["Ada Lovelace", "Alan Turing", "Grace Hopper", "Katherine Johnson", "Margaret Hamilton",
  "Dorothy Vaughan", "Barbara Liskov"].map(title => ({ value: title.split(" ")[0].toLowerCase(), title }));
const events = globalThis.events = [];
class Gatekeeper extends RpcTarget {
  async searchFolders(query) {
    events.push(["search", query]);
    return folders.filter(title => title.toLowerCase().includes(query.toLowerCase()))
      .map(title => ({ value: title.toLowerCase(), title }));
  }
  async searchPeople(query) {
    events.push(["search", query]);
    return people.filter(person => person.title.toLowerCase().includes(query.toLowerCase()));
  }
  async resolvePeople(ids) {
    events.push(["resolve", ids]);
    return people.filter(person => ids.includes(person.value));
  }
}
class Host extends RpcTarget {
  get gatekeeper() { return new Gatekeeper(); }
  async getInitialResource() { return null; }
  async getAcceptedResourceUrlPatterns() { return ["https://files.example.com/folders/*"]; }
  resize(height, layoutHeight) {
    events.push(["resize", height, layoutHeight]);
    document.getElementById("frame").style.height = height + "px";
  }
  setSelectionReady(ready) { events.push(["ready", ready]); }
  forwardScroll() {}
  async ensureResources(patterns) {
    events.push(["ensureResources", patterns]);
    if (patterns[0].endsWith("/refused")) throw new Error("The user closed the pop-up.");
    return false;
  }
}
// A Workshop from before getAcceptedResourceUrlPatterns, as a tab left open across a release runs.
if (location.search === "?older-workshop") delete Host.prototype.getAcceptedResourceUrlPatterns;
// Opened to edit a connection to some people, as a pre-filled configurator is.
if (location.search === "?people") {
  Host.prototype.getInitialResource = async () => ({
    resourceUrl: "https://chat.example.com/people/ada,grace",
    resourceUrlPattern: "https://chat.example.com/people/:people",
  });
}
window.addEventListener("message", event => {
  if (event.data?.type === "handshake") globalThis.frameStub = newMessagePortRpcSession(event.ports[0], new Host());
  else events.push(["message", event.data]);
});
fetch("/frame.html").then(response => response.text()).then(html => {
  document.getElementById("frame").srcdoc = html;
});
`;

let browser: Browser;
let hostPage: string;

beforeAll(async () => {
  browser = await chromium.launch();
  const bundled = await build({
    stdin: { contents: HOST_SCRIPT, resolveDir: join(import.meta.dirname, "..") },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    logLevel: "silent",
  });
  hostPage = `<!DOCTYPE html><html><body>
<iframe id="frame" sandbox="allow-scripts" style="width:600px;height:80px;border:0"></iframe>
<button id="host-control">Add connection</button>
<script type="module">${bundled.outputFiles[0]!.text}</script>
</body></html>`;
});

afterAll(async () => {
  await browser?.close();
});

type Hosted = { page: Page; frame: () => Frame; events(): Promise<unknown[][]>; consoleErrors: string[] };

const host = async (html: string, query = ""): Promise<Hosted> => {
  const page = await browser.newPage();
  const consoleErrors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", error => consoleErrors.push(error.message));
  await page.route("http://host.test/**", route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/frame.html") return route.fulfill({ body: html, contentType: "text/plain" });
    return route.fulfill({ body: hostPage, contentType: "text/html" });
  });
  await page.goto(`http://host.test/${query}`);
  const frame = () => {
    const child = page.frames().find(candidate => candidate !== page.mainFrame());
    if (!child) throw new Error("The configurator frame is missing.");
    return child;
  };
  return {
    page,
    frame,
    events: () => page.evaluate(() => {
      // Set by HOST_SCRIPT before the frame loads.
      const hostGlobals = globalThis as unknown as HostGlobals;
      return hostGlobals.events;
    }),
    consoleErrors,
  };
};

const collect = (page: Page) => page.evaluate(async () => {
  // Set by HOST_SCRIPT once the frame's handshake arrives.
  const hostGlobals = globalThis as unknown as HostGlobals;
  try {
    return { url: String(await hostGlobals.frameStub.collectResourceUrl()) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
});

describe("generated configurator frame", () => {
  it("runs under its own policy and completes the host protocol", async () => {
    const { page, frame, events, consoleErrors } = await host(await frameHtml(FOLDER_PICKER, false));
    try {
      const input = frame().getByRole("combobox", { name: "Folder" });
      await input.click();
      await input.pressSequentially("pro");
      await frame().getByRole("option", { name: "Proposals" }).waitFor();
      await expect.poll(async () => (await events()).filter(([kind]) => kind === "search").at(-1))
        .toEqual(["search", "pro"]);
      await input.press("ArrowDown");
      await input.press("ArrowDown");
      await input.press("Enter");

      await expect.poll(async () => (await events()).filter(([kind]) => kind === "ready").map(([, ready]) => ready))
        .toEqual([false, true]);
      expect(await collect(page)).toEqual({ url: "https://files.example.com/folders/proposals" });
      // The frame grew to fit the open popup and reserved only the form's own height for it.
      const sizes = (await events()).filter(([kind]) => kind === "resize") as [string, number, number][];
      expect(sizes.some(([, height, layoutHeight]) => height > layoutHeight + 40)).toBe(true);
      // A script the policy refused, or a missing global, would show here.
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("tells the module which resource types the host accepts", async () => {
    const { page, frame, events } = await host(await frameHtml(ACCEPTED_TYPES, false));
    try {
      await frame().getByText("Accepts https://files.example.com/folders/*").waitFor();
      await expect.poll(async () => (await events()).filter(([kind]) => kind === "ready").at(-1))
        .toEqual(["ready", true]);
      expect(await collect(page)).toEqual({ url: "https://files.example.com/folders/*" });
    } finally {
      await page.close();
    }
  }, 30_000);

  // A gatekeeper's new frames reach tabs still running the Workshop they were built after.
  it("offers every resource type to a host too old to say which it accepts", async () => {
    const { page, frame, events } = await host(await frameHtml(ACCEPTED_TYPES, false), "?older-workshop");
    try {
      await frame().getByText("Accepts any type").waitFor();
      await expect.poll(async () => (await events()).filter(([kind]) => kind === "ready").at(-1))
        .toEqual(["ready", true]);
      expect(await collect(page)).toEqual({ url: "https://files.example.com/any" });
    } finally {
      await page.close();
    }
  }, 30_000);

  // Only the generated frame has the runtime's styles, so only here can a row overflow the popup.
  it("cuts a long option short to the popup's width, and offers it whole on hover", async () => {
    const { page, frame } = await host(await frameHtml(FOLDER_PICKER, false));
    try {
      await frame().getByRole("combobox", { name: "Folder" }).click();
      const long = frame().getByRole("option", { name: LONG_FOLDER });
      await long.waitFor();
      expect(await frame().getByRole("listbox").evaluate(list => list.scrollWidth - list.clientWidth)).toBe(0);

      const tooltip = (option: typeof long) =>
        option.evaluate(node => node.querySelector("[title]")?.getAttribute("title") ?? "");
      await long.hover();
      expect(await tooltip(long)).toBe(LONG_FOLDER);
      const short = frame().getByRole("option", { name: "Projects" });
      await short.hover();
      expect(await tooltip(short)).toBe("");
    } finally {
      await page.close();
    }
  }, 30_000);

  // Base UI sees focus move only within the frame's document, which leaving for the host is not.
  it("closes its popup when focus leaves the frame for the host", async () => {
    const { page, frame } = await host(await frameHtml(FOLDER_PICKER, false));
    try {
      const option = frame().getByRole("option", { name: "Projects" });
      for (const leave of [() => page.keyboard.press("Tab"), () => page.click("#host-control")]) {
        await frame().getByRole("combobox", { name: "Folder" }).click();
        await option.waitFor();
        await leave();
        expect(await page.locator("#host-control").evaluate(node => node.matches(":focus"))).toBe(true);
        await option.waitFor({ state: "hidden" });
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it("asks the host for access from a Button, and shows its answer or refusal", async () => {
    const { page, frame, events, consoleErrors } = await host(await frameHtml(ACCESS_REQUEST, false));
    try {
      await frame().getByRole("button", { name: "Convert" }).click();
      await expect.poll(() => frame().getByRole("status").textContent()).toBe("Granted: false");
      await frame().getByRole("button", { name: "Refused" }).click();
      await expect.poll(() => frame().getByRole("alert").textContent()).toBe("The user closed the pop-up.");
      expect((await events()).filter(([kind]) => kind === "ensureResources")).toEqual([
        ["ensureResources", ["https://example.com/grant"]],
        ["ensureResources", ["https://example.com/refused"]],
      ]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("reports a failed render to the host when reporting is built in, and never becomes ready", async () => {
    const { page, events } = await host(await frameHtml(FAILING_RENDER, true));
    try {
      await expect.poll(async () => (await events()).filter(([kind]) => kind === "message").length)
        .toBeGreaterThan(0);
      const [[, message]] = (await events()).filter(([kind]) => kind === "message");
      expect(message).toMatchObject({
        type: "gadgets.frontend-error.v1",
        report: { failureSite: "configurator.render", handled: false, exception: { message: "render failure" } },
      });
      expect((await events()).filter(([kind]) => kind === "ready")).toEqual([["ready", false]]);
      expect(await collect(page)).toEqual({ error: expect.stringMatching(/failed to render/i) });
    } finally {
      await page.close();
    }
  }, 30_000);

  // Only the generated frame has the runtime's styles, so only here can the picker's rows be measured.
  it("moves nothing in a hierarchy picker as a search starts and ends", async () => {
    const { page, frame } = await host(await frameHtml(HIERARCHY_PICKER, false));
    try {
      const search = frame().getByRole("searchbox", { name: "Search Drive, or paste a link" });
      await frame().getByRole("option", { name: "Reports" }).waitFor();
      const layout = () => frame().locator("[data-hierarchy-picker]").evaluate(picker => {
        const box = picker.querySelector('[role="listbox"]')!.parentElement!;
        const input = picker.querySelector('input[type="search"]')!;
        return { height: picker.getBoundingClientRect().height, list: box.getBoundingClientRect().top,
          search: input.getBoundingClientRect().width };
      });
      const resting = await layout();

      await search.click();
      expect(await layout()).toEqual(resting);
      await search.pressSequentially("rep");
      await frame().getByText("Search results").waitFor();
      expect(await layout()).toEqual(resting);
      await search.press("Escape");
      await frame().getByRole("option", { name: "Budgets" }).waitFor();
      expect(await layout()).toEqual(resting);
      await search.blur();
      expect(await layout()).toEqual(resting);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("picks several people as wrapping chips, its popup drawn past the form, over the host protocol", async () => {
    const { page, frame, events, consoleErrors } = await host(await frameHtml(PEOPLE_PICKER, false), "?people");
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      const chip = (title: string) => frame().getByRole("button", { name: `Remove ${title}` });
      const resizes = async () => (await events()).filter(([kind]) => kind === "resize") as [string, number, number][];
      await chip("Grace Hopper").waitFor();
      await chip("Ada Lovelace").waitFor();
      // The pre-filled list is looked up in one batch, and never shown as typed text.
      expect((await events()).filter(([kind]) => kind === "resolve")).toEqual([["resolve", ["ada", "grace"]]]);
      expect(await input.inputValue()).toBe("");
      const [, , restingLayout] = (await resizes()).at(-1)!;

      await input.click();
      for (const name of ["Alan Turing", "Katherine Johnson", "Margaret Hamilton", "Dorothy Vaughan"]) {
        await frame().getByRole("option", { name }).click();
      }
      // Opened full width under the chips, however many lines they take.
      const placement = await input.evaluate(field => {
        const chips = field.parentElement!.parentElement!.getBoundingClientRect();
        const popup = field.ownerDocument.querySelector("[data-side]")!.getBoundingClientRect();
        return { below: popup.top >= chips.bottom, width: popup.width - chips.width };
      });
      const lines = await frame().locator('[aria-label^="Remove "]')
        .evaluateAll(removers => new Set(removers.map(remover => Math.round(remover.getBoundingClientRect().top))).size);
      expect({ ...placement, lines }).toEqual({ below: true, width: 0, lines: 2 });
      // The frame drew the open popup past the form, and reserved only the form's own height for it.
      await expect.poll(async () => (await resizes()).some(([, height, layout]) => height > layout + 40)).toBe(true);

      await input.pressSequentially("bar");
      await frame().getByRole("option", { name: "Barbara Liskov" }).waitFor();
      await input.press("ArrowDown");
      await input.press("Enter");
      await frame().getByRole("listbox").waitFor({ state: "hidden" });
      // The chips' second line is the form's, so the host reserves room for it once the popup closes.
      await expect.poll(async () => {
        const [, drawn, layout] = (await resizes()).at(-1)!;
        return drawn <= layout + 8 && layout > restingLayout;
      }).toBe(true);

      await chip("Grace Hopper").click();
      await chip("Grace Hopper").waitFor({ state: "detached" });
      expect(await collect(page)).toEqual({ url: "https://chat.example.com/people/ada,alan,katherine,margaret,dorothy,barbara" });
      expect((await events()).filter(([kind]) => kind === "ready").map(([, ready]) => ready)).toEqual([true]);
      expect((await events()).filter(([kind]) => kind === "resolve")).toHaveLength(1);
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
