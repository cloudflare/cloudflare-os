import { describe, expect, it } from "vitest";
import {
  cardExcerpt,
  html,
  isSafeHtml,
  itemCard,
  SafeHtml,
  safeCardIconUrl,
} from "../src/action-card";

describe("html tagged template and SafeHtml", () => {
  it("escapes HTML characters and composes nested SafeHtml fragments without double escaping", () => {
    const inner = html`<strong>${"<script>alert(1)</script>"}</strong>`;
    const outer = html`<div data-label="${`a "quoted" & 'single'`}">${inner}</div>`;

    expect(isSafeHtml(outer)).toBe(true);
    expect(outer.toHtml()).toBe(
      `<div data-label="a &quot;quoted&quot; &amp; &#39;single&#39;"><strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong></div>`,
    );
  });

  it("renders invisible and bidirectional characters visibly while preserving emoji ZWJ sequences", () => {
    const bidi = html`<span>${"admin\u200B@x.com \u202Eevil"}</span>`;
    expect(bidi.toHtml()).toBe("<span>admin\\u200b@x.com \\u202eevil</span>");

    const emoji = html`<span>${"\u{1F469}\u200D\u{1F4BB}"}</span>`;
    expect(emoji.toHtml()).toBe("<span>\u{1F469}\u200D\u{1F4BB}</span>");
  });

  it("allows equals signs in text while rejecting unquoted attributes, style interpolations, and forged SafeHtml", () => {
    expect(html`<p>Total = ${42}</p>`.toHtml()).toBe("<p>Total = 42</p>");
    expect(html`<div data-eq="a=${"b"}"></div>`.toHtml()).toBe(`<div data-eq="a=b"></div>`);
    expect(() => html`<div title=${"x"}></div>`).toThrow(/Quote attribute/);
    expect(() => html`<div class=tag-${"x"}></div>`).toThrow(/Quote attribute/);
    expect(() => html`<style>.a{color:${"red"}}</style>`).toThrow(/style/);
    expect(() => html`<div>${{ html: "<b>evil</b>" } as unknown as SafeHtml}</div>`).toThrow();
    expect(() => new SafeHtml(Symbol("fake"), "<b>evil</b>")).toThrow(/html/);
    const forged = Object.setPrototypeOf({ toHtml: () => "<b>forged</b>" }, SafeHtml.prototype);
    expect(isSafeHtml(forged)).toBe(false);
    expect(() => html`<div>${forged as SafeHtml}</div>`).toThrow();
    const fragment = html`<span class="label">hi</span>`;
    expect(() => html`<div title="${fragment}"></div>`).toThrow(/attributes/);
    expect(() => html`<div title='${[fragment]}'></div>`).toThrow(/attributes/);
    // Comments with apostrophes do not enter quoted-attribute mode, and stray quotes in unquoted
    // attributes do not open a quoted attribute value.
    expect(html`<!-- don't break -->${fragment}`.toHtml()).toBe(`<!-- don't break --><span class="label">hi</span>`);
    expect(() => html`<!-- ${"nope"} -->`).toThrow(/comments/);
    expect(() => html`<div data-x=foo"bar${"x"}></div>`).toThrow(/Quote attribute/);
    expect(html`<div data-x=foo"bar title="${"ok"}"></div>`.toHtml()).toBe(`<div data-x=foo"bar title="ok"></div>`);
    // Trailing `<` cannot turn an interpolated value into a tag name, and `<style/>` still opens
    // a raw-text style block (style is not a void element in HTML).
    expect(() => html`<p>Alex <${"alex@example.com"}></p>`).toThrow(/Escape literal '<'/);
    expect(() => html`<style/>${"ok"}</style>`).toThrow(/<style>/);
  });
});

describe("safeCardIconUrl and cardExcerpt", () => {
  it("accepts bounded data:image URLs and rejects network URLs, control chars, and oversized icons", () => {
    const valid = "data:image/svg+xml,%3Csvg/%3E";
    expect(safeCardIconUrl(valid)).toBe(valid);
    expect(safeCardIconUrl("https://example.com/icon.svg")).toBeUndefined();
    expect(safeCardIconUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeCardIconUrl("data:image/svg+xml,\n%3Csvg/%3E")).toBeUndefined();
    expect(safeCardIconUrl(`data:image/svg+xml,${"a".repeat(5000)}`)).toBeUndefined();
  });

  it("truncates excerpts on UTF-8 boundaries", () => {
    expect(cardExcerpt("short", 20)).toBe("short");
    const cut = cardExcerpt("hello world", 5);
    expect(cut).toBe("hello...");
  });
});

describe("itemCard", () => {
  it("renders structured ticket markup using ASCII-only template boilerplate and no anchor links", () => {
    const icon = "data:image/svg+xml,%3Csvg/%3E";
    const markup = itemCard({
      iconUrl: icon,
      key: "ENG-42",
      status: { label: "In progress", tone: "info" },
      title: "Fix <retries> & backoff",
      body: "Retry with jitter.",
      attributes: [
        {
          label: "State",
          before: { kind: "badge", label: "To do", tone: "neutral" },
          value: { kind: "badge", label: "In progress", tone: "info" },
        },
        { label: "Labels", value: { kind: "tags", items: ["bug", "p1"] } },
      ],
    }).toHtml();

    expect(markup).toContain(icon);
    expect(markup).toContain("ENG-42");
    expect(markup).toContain("Fix &lt;retries&gt; &amp; backoff");
    expect(markup).toContain("&rarr;");
    expect(markup).not.toContain("<a ");
    // No non-Latin-1 code point in generated card markup (Worker release bundle check).
    expect([...markup].every(ch => ch.charCodeAt(0) <= 0xff)).toBe(true);
  });

  it("drops unsafe icon URLs", () => {
    const markup = itemCard({
      iconUrl: "https://tracker.example/pixel.svg",
      title: "Ticket",
    }).toHtml();
    expect(markup).not.toContain("<img");
  });
});
