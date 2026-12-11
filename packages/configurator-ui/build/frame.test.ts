// The generated frame as the Workshop hosts it: built by `build/`, loaded into a sandboxed `srcdoc`
// iframe in Chromium, and driven over the real Cap'n Web session. What the component suites cannot
// see: that the bundle runs on preact/compat at all, that its content security policy admits exactly
// the scripts the build wrote, and that the host protocol (handshake, readiness, sizing, collection,
// error reports) still holds.
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, devices, type Browser, type BrowserContextOptions, type Frame, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configuratorHtml } from "./html.ts";
import { transpileConfiguratorModule } from "./module.ts";
import { buildConfiguratorRuntime, type ConfiguratorRuntime } from "./runtime.ts";
import { SEARCH_DEBOUNCE_MS } from "../src/runtime/options.ts";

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

/** The same with 240px of form over its field. */
const LOWER_PEOPLE_PICKER = PEOPLE_PICKER.replace('<Section title="People">', '$&<div style={{ height: 240 }} />');

/** What {@link HOST_SCRIPT} leaves on the host page's global object for the test to read. */
type HostGlobals = {
  events: unknown[][];
  frameStub: {
    collectResourceUrl(): Promise<string>;
    updateViewport(iframeTop: number, viewportHeight: number, visibleTop?: number): Promise<void>;
  };
};

/** The Workshop's side, reduced to what the frame sees: `ResourceConfiguratorHost` and a gatekeeper. */
const HOST_SCRIPT = `
import { RpcTarget, newMessagePortRpcSession } from "capnweb";
const folders = ["Projects", "Proposals", "Personal", ${JSON.stringify(LONG_FOLDER)}];
const people = ["Ada Lovelace", "Alan Turing", "Grace Hopper", "Katherine Johnson", "Margaret Hamilton",
  "Dorothy Vaughan", "Barbara Liskov"].map(title => ({ value: title.split(" ")[0].toLowerCase(), title }))
  // Two namesakes that only their team tells apart.
  .concat(["Design", "Sales"].map(team =>
    ({ value: "alexandria-" + team.toLowerCase(), title: "Alexandria Elizabeth Montgomery", subtitle: team })))
  // Two whose address is longer than a narrow popup; two short titles whose details fit beside them;
  // a long title with a short detail; and a title, subtitle and detail that fit together.
  .concat(["Engineering", "Support"].map(team =>
    ({ value: team.toLowerCase() + "-ops", title: team + " Ops", meta: team.toLowerCase() + "-operations@example.com" })))
  .concat(["East", "West"].map(side => ({ value: "qa-" + side.toLowerCase(), title: "QA", meta: "Team Operations " + side })))
  .concat([{ value: "chair", title: "Chair of the Board of Directors and Trustees", meta: "Admin" }])
  .concat([{ value: "repo", title: "cloudflare-os", subtitle: "Public", meta: "TS" }])
  // Two whose description is longer than a narrow popup.
  .concat(["east", "west"].map(side =>
    ({ value: "acme-" + side, title: "acme/rollout-" + side, subtitle: "Shared rollout description text", meta: "private" })))
  // Two namesakes that only a long address tells apart.
  .concat(["East", "West"].map(side =>
    ({ value: "lead-" + side.toLowerCase(), title: "Engineering Lead", meta: "engineering-leadership-" + side.toLowerCase() + "@example.com" })))
  // Two namesakes that only an address in their subtitle tells apart, as groups are.
  .concat(["east", "west"].map(side =>
    ({ value: "regional-" + side, title: "Regional Operations Planning and Coordination", subtitle: side + "@example.com" })))
  // The same, each beside a detail they share.
  .concat(["east", "west"].map(side =>
    ({ value: "quarterly-" + side, title: "Quarterly Planning and Coordination", subtitle: side + "@acme.dev", meta: "Private" })))
  // Four, of which the first only its subtitle and detail together tell apart.
  .concat([["East", "Private"], ["East", "Public"], ["West", "Private"], ["North", "Private"]].map(([subtitle, meta]) =>
    ({ value: "weekly-" + subtitle + "-" + meta, title: "Weekly Planning and Coordination", subtitle, meta })))
  // Two namesakes that only their reference tells apart, as Supabase projects are.
  .concat(["abcdefghijklmnopqrst", "tsrqponmlkjihgfedcba"].map(ref =>
    ({ value: ref, title: "Enterprise Payments Platform", subtitle: "acme \u00b7 us-east-1", meta: ref })))
  // Two whose titles tell them apart, beside a description they share, as Chat spaces are.
  .concat(["East", "West"].map(side =>
    ({ value: "billing-" + side.toLowerCase(), title: "Billing Migration " + side, subtitle: "Space \u00b7 Active 12/13/2026" })));
const events = globalThis.events = [];
class Gatekeeper extends RpcTarget {
  async searchFolders(query) {
    events.push(["search", query]);
    return folders.filter(title => title.toLowerCase().includes(query.toLowerCase()))
      .map(title => ({ value: title.toLowerCase(), title }));
  }
  async searchPeople(query) {
    events.push(["search", query]);
    if (query === "offline") throw new Error("The directory is offline.");
    return people.filter(person => person.title.toLowerCase().includes(query.toLowerCase()));
  }
  // Someone the directory has no name for is known by their address alone.
  async resolvePeople(ids) {
    events.push(["resolve", ids]);
    return ids.map(id => people.find(person => person.value === id) ?? { value: id, title: id });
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
// Opened to edit a connection to some people, as a pre-filled configurator is; in a frame as wide as
// the host lays it out, when it says.
const params = new URLSearchParams(location.search);
if (params.has("people")) {
  Host.prototype.getInitialResource = async () => ({
    resourceUrl: "https://chat.example.com/people/" + (params.get("people") || "ada,grace"),
    resourceUrlPattern: "https://chat.example.com/people/:people",
  });
}
if (params.has("width")) document.getElementById("frame").style.width = params.get("width") + "px";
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

/** `device`: what the page is opened on, such as a touch screen, whose pointer is coarse. */
const host = async (html: string, query = "", device: BrowserContextOptions = {}): Promise<Hosted> => {
  const page = await browser.newPage(device);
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

/**
 * Whether a MultiAutocomplete's chips overflow and scroll within its box, with room for their rings
 * and its search above them rather than over them; and whether the search has focus.
 */
const searchAboveChips = (input: Locator) => input.evaluate(field => {
  const chips = field.nextElementSibling!;
  const chipsBox = chips.getBoundingClientRect();
  return {
    scrolls: chips.scrollHeight > chips.clientHeight,
    contained: chipsBox.bottom <= field.parentElement!.getBoundingClientRect().bottom + 1,
    ringRoom: chips.firstElementChild!.getBoundingClientRect().left - chipsBox.left >= 1,
    above: field.getBoundingClientRect().bottom <= chipsBox.top + 1,
    focused: field === field.ownerDocument.activeElement,
  };
});

/** Tells the frame, at the top of the host's viewport, where the host cuts it off. */
const updateViewport = (page: Page, viewportHeight: number, ...visibleTop: [number?]) =>
  page.evaluate(async ([height, ...top]) => {
    await (globalThis as unknown as HostGlobals).frameStub.updateViewport(0, height!, ...top);
  }, [viewportHeight, ...visibleTop]);

const edges = (element: Locator) => element.evaluate(node => {
  const { top, bottom } = node.getBoundingClientRect();
  return { top, bottom };
});

/** Which side of its input the open popup is on, and how tall it is. */
const popupPlace = (input: Locator) => input.evaluate(field => {
  const search = field.getBoundingClientRect();
  const { top, bottom, height } = field.ownerDocument.querySelector("[data-side]")!.getBoundingClientRect();
  return { side: bottom <= search.top ? "above" : top >= search.bottom ? "below" : "over", height: Math.round(height) };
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
  it("closes its popup and lets go of its input when focus leaves the frame for the host", async () => {
    const { page, frame } = await host(await frameHtml(FOLDER_PICKER, false));
    try {
      const input = frame().getByRole("combobox", { name: "Folder" });
      const option = frame().getByRole("option", { name: "Projects" });
      for (const leave of [() => page.keyboard.press("Tab"), () => page.click("#host-control")]) {
        await input.click();
        await option.waitFor();
        await leave();
        expect(await page.locator("#host-control").evaluate(node => node.matches(":focus"))).toBe(true);
        await option.waitFor({ state: "hidden" });
        expect(await input.evaluate(field => field === field.ownerDocument.activeElement)).toBe(false);
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it("puts its popup above its input only for a host that says where it cuts the frame off above", async () => {
    const { page, frame, consoleErrors } = await host(await frameHtml(LOWER_PEOPLE_PICKER, false));
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      await input.click();
      await frame().getByRole("option", { name: "Ada Lovelace" }).waitFor();
      const { bottom } = await edges(input);
      // An older host says nothing of what is above.
      await updateViewport(page, bottom + 12 + 54);
      await expect.poll(() => popupPlace(input)).toEqual({ side: "below", height: 54 });
      await updateViewport(page, bottom + 12 + 54, 0);
      await expect.poll(() => popupPlace(input)).toMatchObject({ side: "above" });
      await updateViewport(page, bottom + 12 + 54);
      await expect.poll(() => popupPlace(input)).toEqual({ side: "below", height: 54 });
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);

  // Only here do the runtime's styles limit the popup's height, and so scroll its list.
  it("keeps the option Enter would pick, and in view, as its popup gets shorter and changes sides", async () => {
    const { page, frame, consoleErrors } = await host(await frameHtml(LOWER_PEOPLE_PICKER, false));
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      await input.click();
      const option = (name: string) => frame().getByRole("option", { name });
      // Highlighted, a pick leaves the arrows to go on from there.
      await option("Ada Lovelace").click();
      const arrowTo = async (name: string) => {
        for (let presses = 0; presses < 10 && await option(name).getAttribute("data-highlighted") === null; presses++) {
          await input.press("ArrowDown");
        }
      };
      const inView = async (name: string) => {
        const [row, list] = [await edges(option(name)), await edges(frame().getByRole("listbox"))];
        const highlighted = await option(name).getAttribute("data-highlighted") !== null;
        return highlighted && row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
      };
      const { top, bottom } = await edges(input);

      const listHeight = async () => {
        const box = await edges(frame().getByRole("listbox"));
        return Math.round(box.bottom - box.top);
      };

      await arrowTo("Alan Turing");
      // Collapsing to 0 when the input scrolls out of view must not scroll the row above the list.
      await updateViewport(page, top - 10, 0);
      await expect.poll(listHeight).toBe(0);
      await updateViewport(page, bottom + 12 + 120, 0);
      await expect.poll(() => popupPlace(input)).toEqual({ side: "below", height: 120 });
      await expect.poll(() => inView("Alan Turing")).toBe(true);

      // Highlighting a lower row, collapsing to 0, and recovering into tighter room above still reveals it.
      await updateViewport(page, 800, 0);
      await arrowTo("Margaret Hamilton");
      await updateViewport(page, top - 10, 0);
      await expect.poll(listHeight).toBe(0);
      await updateViewport(page, bottom + 12 + 54, top - 12 - 78);
      await expect.poll(() => popupPlace(input)).toEqual({ side: "above", height: 78 });
      await expect.poll(() => inView("Margaret Hamilton")).toBe(true);
      await input.press("Enter");

      await arrowTo("Dorothy Vaughan");
      await updateViewport(page, 800, 0);
      await expect.poll(() => popupPlace(input)).toEqual({ side: "below", height: 240 });
      await updateViewport(page, bottom + 12 + 54, top);
      await expect.poll(() => popupPlace(input)).toEqual({ side: "below", height: 54 });
      await expect.poll(() => inView("Dorothy Vaughan")).toBe(true);
      await input.press("Enter");
      expect(await collect(page)).toEqual({ url: "https://chat.example.com/people/ada,margaret,dorothy" });
      expect(consoleErrors).toEqual([]);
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
      // Opened as wide as the input, just under it, over the chips however many lines they take.
      const placement = await input.evaluate(field => {
        const search = field.getBoundingClientRect();
        const popup = field.ownerDocument.querySelector("[data-side]")!.getBoundingClientRect();
        return { below: popup.top >= search.bottom && popup.top < search.bottom + 10, width: popup.width - search.width };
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

  // The Workshop lays the frame out no taller than 4,000px, and does not scroll it.
  it("keeps a large selection short enough that its search stays in the frame, and in view", async () => {
    const ids = Array.from({ length: 200 }, (_, index) => `person${index}@example.com`);
    const { page, frame, events } = await host(await frameHtml(PEOPLE_PICKER, false), `?people=${ids.join(",")}&width=324`);
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      await frame().getByRole("button", { name: `Remove ${ids.at(-1)}` }).waitFor({ state: "attached" });
      await expect.poll(async () => (await events()).findLast(([kind]) => kind === "resize")?.[1]).toBeLessThan(600);
      // Before anything scrolls it there.
      expect(await searchAboveChips(input)).toEqual({ scrolls: true, contained: true, ringRoom: true, above: true, focused: false });

      await input.click();
      expect(await input.evaluate(field => field.getBoundingClientRect().bottom <= field.ownerDocument.documentElement.clientHeight)).toBe(true);
      await input.pressSequentially("ada");
      await frame().getByRole("option", { name: "Ada Lovelace" }).waitFor();
      // Under the input, not the 192px of chips, so it starts where the host shows the input.
      expect(await input.evaluate(field =>
        field.ownerDocument.querySelector("[data-side]")!.getBoundingClientRect().top - field.getBoundingClientRect().bottom))
        .toBeLessThan(10);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("keeps its focused search in view as picks add rows to chips scrolled to their end", async () => {
    const ids = Array.from({ length: 8 }, (_, index) => `person${index}@example.com`);
    const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false), `?people=${ids.join(",")}&width=324`);
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      await frame().getByRole("button", { name: `Remove ${ids.at(-1)}` }).waitFor();
      await input.click();
      // As someone reading the last chips leaves them.
      await input.evaluate(field => field.nextElementSibling!.scrollTo({ top: field.nextElementSibling!.scrollHeight }));
      for (const name of ["Alan Turing", "Katherine Johnson", "Margaret Hamilton"]) {
        await frame().getByRole("option", { name }).click();
        // By label: while the popup is open, Base UI hides the chips from the accessibility tree.
        await frame().locator(`[aria-label="Remove ${name}"]`).waitFor({ state: "attached" });
        expect(await searchAboveChips(input)).toEqual({ scrolls: true, contained: true, ringRoom: true, above: true, focused: true });
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it("keeps a long chip's remove button inside a narrow frame", async () => {
    const address = "someone.with.a.rather.long.address@example.com";
    const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false), `?people=${address}&width=254`);
    try {
      const remove = frame().getByRole("button", { name: `Remove ${address}` });
      await remove.waitFor();
      expect(await remove.evaluate(button => button.getBoundingClientRect().right <= button.ownerDocument.documentElement.clientWidth)).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("cuts namesake chips' shared title short in a narrow frame, never what tells them apart", async () => {
    const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false), "?people=alexandria-design,alexandria-sales&width=254");
    try {
      for (const team of ["Design", "Sales"]) {
        const remove = frame().getByRole("button", { name: `Remove Alexandria Elizabeth Montgomery (${team})` });
        await remove.waitFor();
        expect(await remove.evaluate(button => {
          const [title, detail] = button.previousElementSibling!.children;
          return {
            detail: detail!.textContent,
            titleCut: title!.scrollWidth > title!.clientWidth,
            detailCut: detail!.scrollWidth > detail!.clientWidth,
            beforeRemove: detail!.getBoundingClientRect().right <= button.getBoundingClientRect().left,
          };
        })).toEqual({ detail: ` (${team})`, titleCut: true, detailCut: false, beforeRemove: true });
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it("fits each chip's title and detail to their text in a narrow frame, sharing it when they run out", async () => {
    const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false),
      "?people=ada,qa-east,qa-west,lead-east,lead-west&width=254");
    try {
      await frame().getByRole("button", { name: /^Remove Engineering Lead \(.*west/ }).waitFor();
      const chips = await frame().locator('[aria-label^="Remove "]').evaluateAll(removers => removers.map(remover => {
        const label = remover.previousElementSibling!;
        const { children } = label;
        return {
          width: label.clientWidth,
          parts: Array.from({ length: children.length }, (_, index) =>
            ({ width: children[index]!.clientWidth, cut: children[index]!.scrollWidth > children[index]!.clientWidth })),
          inFrame: remover.getBoundingClientRect().right <= remover.ownerDocument.documentElement.clientWidth,
        };
      }));
      const [ada, ...rest] = chips;
      // Shrink-wrapped to its text: neither collapsed nor stretched.
      expect(ada!.parts).toEqual([{ width: ada!.width, cut: false }]);
      expect(ada!.width).toBeGreaterThan(40);
      expect(ada!.width).toBeLessThan(150);
      // A short title leaves its detail the rest.
      expect(rest.slice(0, 2).map(chip => chip.parts.map(part => part.cut))).toEqual([[false, false], [false, false]]);
      // Long ones share it, each in view, and the remove button stays in the frame.
      for (const chip of rest.slice(2)) {
        expect(chip.parts.map(part => part.width > 40)).toEqual([true, true]);
        expect(chip.parts.map(part => part.cut)).toEqual([true, true]);
      }
      expect(chips.map(chip => chip.inFrame)).toEqual([true, true, true, true, true]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("shares an option's row between its title and detail as their text needs, in a narrow frame", async () => {
    const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false), "?width=254");
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      await input.click();
      const rows = async (query: string, last: string) => {
        await input.fill(query);
        await frame().getByRole("option", { name: last }).waitFor();
        return frame().getByRole("option").evaluateAll(options => options.map(option => {
          const { children } = option.querySelector(".items-baseline")!;
          const parts = Array.from({ length: children.length }, (_, index) => children[index]!);
          return { room: parts.map(part => part.clientWidth >= 50), cut: parts.map(part => part.scrollWidth > part.clientWidth) };
        }));
      };
      // A short title leaves its detail the rest of the row.
      const whole = { room: [false, true], cut: [false, false] };
      expect(await rows("qa", "QA Team Operations West")).toEqual([whole, whole]);
      // A long detail leaves room for the title, and is cut.
      const sharing = { room: [true, true], cut: [expect.any(Boolean), true] };
      expect(await rows("ops", "Support Ops support-operations@example.com")).toEqual([sharing, sharing]);
      // A short detail stays whole beside a long title, which is cut.
      expect(await rows("chair", "Chair of the Board of Directors and Trustees Admin"))
        .toEqual([{ room: [true, false], cut: [true, false] }]);
      // Three that fit together each take only what they need.
      expect(await rows("cloudflare", "cloudflare-os Public TS"))
        .toEqual([{ room: [true, false, false], cut: [false, false, false] }]);
      // A description gives way first, leaving title and detail whole.
      const described = { room: [true, false, false], cut: [false, true, false] };
      expect(await rows("acme", "acme/rollout-west Shared rollout description text private")).toEqual([described, described]);
      // The title namesakes share gives way to what tells them apart, such as a group's address in its
      // subtitle, as does a detail they share; a subtitle beside titles that differ gives way first.
      const addressed = { room: [true, true], cut: [true, false] };
      expect(await rows("regional", "Regional Operations Planning and Coordination west@example.com"))
        .toEqual([addressed, addressed]);
      const addressedFirst = { room: [true, true, false], cut: [true, false, true] };
      expect(await rows("quarterly", "Quarterly Planning and Coordination west@acme.dev Private"))
        .toEqual([addressedFirst, addressedFirst]);
      // To both, on a row that shares each with some other; else to the one it alone has.
      expect(await rows("weekly", "Weekly Planning and Coordination North Private")).toEqual([
        { room: [true, false, false], cut: [true, false, false] },
        { room: [true, false, false], cut: [true, true, false] },
        { room: [true, false, false], cut: [true, false, true] },
        { room: [true, false, false], cut: [true, false, true] },
      ]);
      const titled = { room: [true, false], cut: [false, true] };
      expect(await rows("billing", "Billing Migration West Space \u00b7 Active 12/13/2026")).toEqual([titled, titled]);
    } finally {
      await page.close();
    }
  }, 30_000);

  // Base UI reports text as it is composed only on Android, which it tells by the user agent as it loads.
  it("searches for text as an Android keyboard composes it, and again once committed only if it changed or failed", async () => {
    const { page, frame, events } = await host(await frameHtml(PEOPLE_PICKER, false), "", { userAgent: devices["Pixel 7"].userAgent });
    try {
      const keyboard = await page.context().newCDPSession(page);
      const compose = (text: string) =>
        keyboard.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      const commit = (text: string) => keyboard.send("Input.insertText", { text });
      const searches = async () => (await events()).filter(([kind]) => kind === "search").map(([, query]) => query);
      const pastDebounce = () => page.waitForTimeout(SEARCH_DEBOUNCE_MS + 100);
      const input = frame().getByRole("combobox", { name: "People" });
      await input.click();
      await frame().getByRole("option", { name: "Ada Lovelace" }).waitFor();

      await compose("gr");
      const grace = frame().getByRole("option", { name: "Grace Hopper" });
      await grace.waitFor();
      await frame().getByRole("option", { name: "Ada Lovelace" }).waitFor({ state: "detached" });
      const listed = await grace.elementHandle();
      await commit("gr");
      await pastDebounce();
      expect(await searches()).toEqual(["", "gr"]);
      // Listed throughout, rather than withdrawn and listed again.
      expect(await listed!.evaluate(node => node.isConnected)).toBe(true);

      // Committed before its search is due, it is still searched for once.
      await input.fill("");
      await compose("al");
      await commit("al");
      await pastDebounce();
      expect((await searches()).slice(2).filter(Boolean)).toEqual(["al"]);

      // Converted as it is committed.
      await input.fill("");
      await compose("\u3042");
      await expect.poll(async () => (await searches()).at(-1)).toBe("\u3042");
      await commit("\u671d");
      await expect.poll(async () => (await searches()).at(-1)).toBe("\u671d");

      await input.fill("");
      await compose("offline");
      await frame().getByText("The directory is offline.").waitFor();
      await commit("offline");
      await expect.poll(async () => (await searches()).filter(query => query === "offline")).toHaveLength(2);
    } finally {
      await page.close();
    }
  }, 30_000);

  // On touch, no hover offers what is cut.
  it("shows the whole reference that tells namesakes apart in a narrow touch frame, and some of their title", async () => {
    const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false), "?width=254", { hasTouch: true });
    try {
      const input = frame().getByRole("combobox", { name: "People" });
      await input.tap();
      const rows = async (query: string, last: RegExp) => {
        await input.fill(query);
        await frame().getByRole("option", { name: last }).waitFor();
        return frame().getByRole("option").evaluateAll(options => options.map(option => {
          const { children } = option.querySelector(".items-baseline")!;
          const [title, detail] = [children[0]!, children[children.length - 1]!];
          return { title: title.clientWidth >= 20, detail: detail.clientWidth >= 100, detailCut: detail.scrollWidth > detail.clientWidth };
        }));
      };
      const whole = { title: true, detail: true, detailCut: false };
      expect(await rows("enterprise", /tsrqponmlkjihgfedcba/)).toEqual([whole, whole]);
      // One too long to fit beside any title takes most of the row, not all of it.
      const long = { title: true, detail: true, detailCut: true };
      expect(await rows("lead", /leadership-west/)).toEqual([long, long]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("searches in 16px text on a touch screen, which iOS does not zoom in on, and denser text otherwise", async () => {
    for (const touch of [true, false]) {
      const { page, frame } = await host(await frameHtml(PEOPLE_PICKER, false), "?width=254", { hasTouch: touch });
      try {
        const input = frame().getByRole("combobox", { name: "People" });
        expect(await input.evaluate(field => field.ownerDocument.defaultView!.getComputedStyle(field).fontSize))
          .toBe(touch ? "16px" : "14px");
      } finally {
        await page.close();
      }
    }
  }, 30_000);
});
