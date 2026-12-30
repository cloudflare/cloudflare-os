import { describe, expect, it, vi } from "vitest";
import {
  accessDeniedCard, alwaysListeningCard, botReplyCard, botStatusCard, connectSpaceCard, escapeCardHtml, gadgetHelpCard, gadgetPickerCard,
  gadgetPickerResolvedCard, requireCardFits, validatePostOptions, workshopUrlFor, type ChatAppCard,
} from "../src/chat-app-cards";
import { chatCardsFromRaw } from "../src/chat-cards";
import { pendingMessageInfo } from "../src/chat-state";

const schedule = { materialIcon: { name: "schedule" } };
const material = (name: string) => ({ materialIcon: { name } });

describe("botReplyCard", () => {
  it("heads the reply with the gadget and its owner, with no icon, then its Markdown, notice and links", () => {
    expect(botReplyCard({
      displayName: "Ping Bot", ownerName: "Ada", text: "**done**", notice: "As of 10:00",
      links: [{ label: "Open", url: "https://example.com/" }],
    })).toEqual({
      cardsV2: [{ cardId: "bot-reply", card: {
        header: { title: "Ping Bot", subtitle: "Ada's gadget" },
        sections: [{ widgets: [
          { textParagraph: { text: "**done**", textSyntax: "MARKDOWN" } },
          { chipList: { chips: [{ label: "As of 10:00", icon: schedule, disabled: true }] } },
          { buttonList: { buttons: [{
            text: "Open", icon: { materialIcon: { name: "open_in_new" } }, type: "OUTLINED",
            onClick: { openLink: { url: "https://example.com/" } },
          }] } },
        ] }],
      } }],
      fallbackText: "Ping Bot: **done**",
    });
  });

  it("names its files when they are all it posts, since Chat refuses an empty card", () => {
    const one = botReplyCard({ displayName: "Ping Bot", text: "", files: ["a<b>.png"] });
    expect(one.cardsV2[0].card.sections[0].widgets).toEqual([{ decoratedText: {
      startIcon: material("attach_file"), topLabel: "Attached file", text: "a&lt;b&gt;.png", wrapText: true,
    } }]);
    expect(one.fallbackText).toBe("Ping Bot: a<b>.png");
    expect(botReplyCard({ displayName: "Ping Bot", text: "", files: ["a.png", "b.pdf"] }).cardsV2[0].card.sections[0]
      .widgets[0]).toMatchObject({ decoratedText: { topLabel: "2 attached files", text: "a.png, b.pdf" } });
    expect(botReplyCard({ displayName: "Ping Bot", text: "hi", files: ["a.png"] }).cardsV2[0].card.sections[0].widgets)
      .toEqual([{ textParagraph: { text: "hi", textSyntax: "MARKDOWN" } }]);
  });

  it("leaves out the subtitle without an owner's name, and cuts a long fallback", () => {
    const { cardsV2, fallbackText } = botReplyCard({ displayName: "Ping Bot", text: "x".repeat(500) });
    expect(cardsV2[0].card.header).toEqual({ title: "Ping Bot" });
    expect([...fallbackText]).toHaveLength(200);
    expect(fallbackText.endsWith("...")).toBe(true);
  });

  it.each([
    "[Report `]`](https://example.test/?sig=secret)",
    "See [Download](https://files.example/r?sig=secret) and more",
  ])("never shows a Markdown link in the fallback, which notifications show as it is: %s", text => {
    expect(botReplyCard({ displayName: "Ping Bot", text, heading: { title: "Weekly report" } }).fallbackText)
      .toBe("Ping Bot: Weekly report");
    expect(botReplyCard({ displayName: "Ping Bot", text, fields: [{ label: "Status", value: "Ready" }] }).fallbackText)
      .toBe("Ping Bot: Status: Ready");
    expect(botReplyCard({ displayName: "Ping Bot", text }).fallbackText)
      .toBe("Ping Bot: Open Google Chat to read this message");
  });

  it("shows plain text with no Markdown link in the fallback as it is, a heading notwithstanding", () => {
    expect(botReplyCard({ displayName: "Ping Bot", text: "Deploy [42] (prod) is done", heading: { title: "Deploys" } })
      .fallbackText).toBe("Ping Bot: Deploy [42] (prod) is done");
  });

  it("puts a heading first: its title bold and escaped as HTML, its subtitle a plain label, its icon", () => {
    const { cardsV2 } = botReplyCard({ displayName: "Ping Bot", text: "hi", heading: {
      title: "<Deploy> & 'go'", subtitle: "Q3 <plan> & co", icon: "calendar",
    } });
    expect(cardsV2[0].card.sections).toEqual([{ widgets: [
      { decoratedText: {
        startIcon: { materialIcon: { name: "calendar_today" } },
        text: "<b>&lt;Deploy&gt; &amp; &#39;go&#39;</b>",
        bottomLabel: "Q3 <plan> & co",
        wrapText: true,
      } },
      { textParagraph: { text: "hi", textSyntax: "MARKDOWN" } },
    ] }]);
  });

  it("shows a heading without a subtitle or icon as its title alone", () => {
    expect(botReplyCard({ displayName: "Ping Bot", text: "hi", heading: { title: "Standup" } })
      .cardsV2[0].card.sections[0].widgets[0]).toEqual({ decoratedText: { text: "<b>Standup</b>", wrapText: true } });
  });

  it("shows each field after the text: its label plain, its value escaped as HTML with line breaks kept", () => {
    const { cardsV2 } = botReplyCard({ displayName: "Ping Bot", text: "hi", fields: [
      { label: "Owner <b>", value: "Ada <x>\nand Bob & co", icon: "person" },
      { label: "When", value: "Tue 10:00" },
    ] });
    expect(cardsV2[0].card.sections[0].widgets).toEqual([
      { textParagraph: { text: "hi", textSyntax: "MARKDOWN" } },
      { decoratedText: {
        startIcon: { materialIcon: { name: "person" } }, topLabel: "Owner <b>",
        text: "Ada &lt;x&gt;<br>and Bob &amp; co", wrapText: true,
      } },
      { decoratedText: { topLabel: "When", text: "Tue 10:00", wrapText: true } },
    ]);
  });

  it("leaves out a blank text, its fallback summing up the heading, else the first field", () => {
    const headed = botReplyCard({ displayName: "Ping Bot", text: " \n", heading: { title: "Standup", subtitle: "Room 4" } });
    expect(headed.cardsV2[0].card.sections[0].widgets.map(Object.keys)).toEqual([["decoratedText"]]);
    expect(headed.fallbackText).toBe("Ping Bot: Standup - Room 4");
    expect(botReplyCard({ displayName: "Ping Bot", text: "", heading: { title: "Standup" } }).fallbackText)
      .toBe("Ping Bot: Standup");
    const fielded = botReplyCard({ displayName: "Ping Bot", text: "", fields: [
      { label: "When", value: "Tue 10:00" }, { label: "Where", value: "Room 4" },
    ] });
    expect(fielded.cardsV2[0].card.sections[0].widgets.map(Object.keys)).toEqual([["decoratedText"], ["decoratedText"]]);
    expect(fielded.fallbackText).toBe("Ping Bot: When: Tue 10:00");
  });

  it("styles links: outlined with an open icon by default, filled in blue, borderless, each icon as asked", () => {
    const url = "https://example.com/";
    const { cardsV2 } = botReplyCard({ displayName: "Ping Bot", text: "hi", links: [
      { label: "Default", url },
      { label: "Event", url, icon: "calendar" },
      { label: "Bare", url, icon: null },
      { label: "Filled", url, style: "filled" },
      { label: "Filled done", url, style: "filled", icon: "check" },
      { label: "Quiet", url, style: "borderless" },
    ] });
    expect(cardsV2[0].card.sections[0].widgets[1]).toEqual({ buttonList: { buttons: [
      { text: "Default", icon: material("open_in_new"), type: "OUTLINED", onClick: { openLink: { url } } },
      { text: "Event", icon: material("calendar_today"), type: "OUTLINED", onClick: { openLink: { url } } },
      { text: "Bare", type: "OUTLINED", onClick: { openLink: { url } } },
      { text: "Filled", type: "FILLED", color: { red: 0.043, green: 0.341, blue: 0.816 }, onClick: { openLink: { url } } },
      { text: "Filled done", icon: material("check_circle"), type: "FILLED",
        color: { red: 0.043, green: 0.341, blue: 0.816 }, onClick: { openLink: { url } } },
      { text: "Quiet", type: "BORDERLESS", onClick: { openLink: { url } } },
    ] } });
  });

  it("puts details in a second section, collapsed, under an escaped header, their Markdown kept exactly", () => {
    const text = "    SELECT 1\n      FROM t";
    expect(botReplyCard({ displayName: "Ping Bot", text: "hi", details: { text } }).cardsV2[0].card.sections[1]).toEqual({
      header: "Details", collapsible: true, uncollapsibleWidgetsCount: 0,
      widgets: [{ textParagraph: { text, textSyntax: "MARKDOWN" } }],
    });
    expect(botReplyCard({ displayName: "Ping Bot", text: "hi", details: { title: "Logs & <more>", text: "x" } })
      .cardsV2[0].card.sections[1].header).toBe("Logs &amp; &lt;more&gt;");
  });

  it("orders a full reply: heading, text, fields, notice, links, then details", () => {
    const { cardsV2 } = botReplyCard({
      displayName: "Ping Bot", text: "hi", heading: { title: "T" }, fields: [{ label: "L", value: "V" }],
      notice: "N", links: [{ label: "Open", url: "https://example.com/" }], details: { text: "D" },
    });
    expect(cardsV2[0].card.sections.map(section => section.widgets.map(Object.keys).flat())).toEqual([
      ["decoratedText", "textParagraph", "decoratedText", "chipList", "buttonList"],
      ["textParagraph"],
    ]);
  });
});

describe("botStatusCard", () => {
  it("escapes its text as HTML, with the waiting chip when asked", () => {
    expect(botStatusCard({ displayName: "Ping Bot", text: "<b> & 'x'", waitingChip: true })).toEqual({
      cardsV2: [{ cardId: "bot-status", card: {
        header: { title: "Ping Bot" },
        sections: [{ widgets: [
          { textParagraph: { text: "&lt;b&gt; &amp; &#39;x&#39;" } },
          { chipList: { chips: [{ label: "Waiting for approval", icon: schedule, disabled: true }] } },
        ] }],
      } }],
      // Its text is changed in place, which its fallback can't be, so that names no stage.
      fallbackText: "Ping Bot: Open Google Chat for question status",
    });
  });

  it("has no header without a gadget's name", () => {
    expect(botStatusCard({ text: "Thinking..." })).toEqual({
      cardsV2: [{ cardId: "bot-status", card: { sections: [{ widgets: [{ textParagraph: { text: "Thinking..." } }] }] } }],
      fallbackText: "Open Google Chat for question status",
    });
  });
});

describe("connectSpaceCard", () => {
  const notConnected = "No gadget is connected to this conversation yet. To connect one, open a gadget's " +
    "Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";

  it("says how to connect a gadget, with no button without a Workshop address", () => {
    expect(connectSpaceCard({ context: "notConnected" })).toEqual({
      cardsV2: [{ cardId: "connect-space", card: { sections: [{ widgets: [
        { decoratedText: {
          startIcon: { materialIcon: { name: "link" } }, text: "<b>Connect this space</b>", wrapText: true,
        } },
        // A paragraph, which wraps, where a bottom label is cut short.
        { textParagraph: { text: "No gadget is connected to this conversation yet. To connect one, open a gadget&#39;s " +
          "Connections in Cloudflare OS, add &quot;Google Chat Bot&quot;, and turn on its hook." } },
      ] }] } }],
      fallbackText: notConnected,
    });
  });

  it("greets, with a button to the Workshop when its address is known", () => {
    const { cardsV2, fallbackText } = connectSpaceCard({ context: "greet", workshopUrl: "https://w.example/" });
    expect(fallbackText).toBe(`Hi, I'm Cloudflare OS. ${notConnected}`);
    expect(cardsV2[0].card.sections[0].widgets).toHaveLength(3);
    expect(cardsV2[0].card.sections[0].widgets[1]).toEqual({ textParagraph: { text: escapeCardHtml(fallbackText) } });
    expect(cardsV2[0].card.sections[0].widgets[2]).toEqual({ buttonList: { buttons: [{
      text: "Connect a gadget", type: "FILLED", color: { red: 0.043, green: 0.341, blue: 0.816 },
      onClick: { openLink: { url: "https://w.example/" } },
    }] } });
  });
});

describe("accessDeniedCard", () => {
  it.each([
    ["none", "You don't have access to any gadgets in this conversation."],
    ["gadget", "You can't prompt that gadget."],
  ] as const)("tells the asker they may not prompt (%s), naming no gadget", (scope, text) => {
    expect(accessDeniedCard(scope)).toEqual({
      cardsV2: [{ cardId: "access-denied", card: { sections: [{ widgets: [{ textParagraph: { text } }] }] } }],
      fallbackText: text,
    });
  });
});

describe("gadgetPickerCard", () => {
  it("offers a button per gadget, each calling the endpoint with the pick and its connection", () => {
    expect(gadgetPickerCard({
      pickId: "p1", actionUrl: "https://gk.example/chat/events", question: " \n ",
      candidates: [{ connectionId: "c1", displayName: "Ping Bot" }, { connectionId: "c2", displayName: "Echo Two" }],
    })).toEqual({
      cardsV2: [{ cardId: "gadget-picker", card: { sections: [{ widgets: [
        { textParagraph: { text: "Which gadget is this for?" } },
        { buttonList: { buttons: ["c1", "c2"].map((connectionId, i) => ({
          text: ["Ping Bot", "Echo Two"][i], type: "OUTLINED",
          onClick: { action: { function: "https://gk.example/chat/events", parameters: [
            { key: "action", value: "pickBot" }, { key: "pickId", value: "p1" },
            { key: "connectionId", value: connectionId },
          ] } },
        })) } },
      ] }] } }],
      fallbackText: "Which gadget is this for? Ping Bot, Echo Two",
    });
  });

  it("repeats the start of the question on one line, escaped as HTML, its Markdown shown as typed", () => {
    const widgets = (question: string) => gadgetPickerCard({
      pickId: "p1", actionUrl: "https://gk.example/chat/events", question, title: "Choose another:",
      candidates: [{ connectionId: "c1", displayName: "Ping Bot" }],
    }).cardsV2[0].card.sections[0].widgets;
    expect(widgets(" what\n\n is <b>this</b>\t*for*? ").slice(0, 2)).toEqual([
      { textParagraph: { text: "Choose another:" } },
      { textParagraph: { text: "<i>what is &lt;b&gt;this&lt;/b&gt; *for*?</i>" } },
    ]);
    expect(widgets("x".repeat(81))[1]).toEqual({ textParagraph: { text: `<i>${"x".repeat(77)}...</i>` } });
    expect(widgets("\u{1F600}".repeat(80))[1]).toEqual({ textParagraph: { text: `<i>${"\u{1F600}".repeat(80)}</i>` } });
  });

  it("replaces its buttons with what became of the pick", () => {
    expect(gadgetPickerResolvedCard("Sent to **Ping Bot**.")).toEqual({
      cardsV2: [{ cardId: "gadget-picker", card: { sections: [{ widgets: [
        { textParagraph: { text: "Sent to **Ping Bot**.", textSyntax: "MARKDOWN" } },
      ] }] } }],
    });
  });
});

describe("gadgetHelpCard", () => {
  it("lists each gadget by the slug that addresses it", () => {
    expect(gadgetHelpCard([{ connectionId: "c1", slug: "ping-bot", displayName: "Ping Bot" }])).toEqual({
      cardsV2: [{ cardId: "gadget-help", card: {
        header: { title: "Gadgets in this conversation" },
        sections: [{ widgets: [
          { textParagraph: { text: "- `ping-bot:` Ping Bot", textSyntax: "MARKDOWN" } },
          { textParagraph: { text: "Mention me and start your message with one of these." } },
        ] }],
      } }],
      fallbackText: "Gadgets in this conversation:\n`ping-bot:` Ping Bot\nMention me and start your message with one of these.",
    });
  });
});

/** Each section of a card: its header, and its first paragraph. */
const sections = (card: ChatAppCard) => card.cardsV2[0].card.sections.map(({ header, widgets }) =>
  [header, "textParagraph" in widgets[0] && widgets[0].textParagraph.text]);
/** 350 gadgets of a `kind`, two of which don't fit in one message. */
const manyGadgets = (kind: string) => Array.from({ length: 350 }, (_, i) =>
  ({ connectionId: `${kind}${i}`, slug: `${kind}-${i}-${"x".repeat(30)}`, displayName: `${kind} ${i}` }));

describe("gadgetHelpCard with Always-listening gadgets", () => {
  const ping = { connectionId: "c1", slug: "ping-bot", displayName: "Ping Bot" };
  const triage = { connectionId: "c2", slug: "triage", displayName: "Triage" };

  it("lists them apart from those that answer @mentions, saying they need none", () => {
    const card = gadgetHelpCard([ping], undefined, [triage]);
    expect(sections(card)).toEqual([["When @mentioned", "- `ping-bot:` Ping Bot"], ["Always listening", "- `triage:` Triage"]]);
    expect(card.cardsV2[0].card.sections[1].widgets[1]).toEqual({ textParagraph: { text: expect.stringContaining("without an @mention") } });
  });

  it("lists them alone where no gadget answers @mentions", () => {
    expect(sections(gadgetHelpCard([], undefined, [triage]))).toEqual([["Always listening", "- `triage:` Triage"]]);
  });

  it("explains that no @mention gadgets are available to the asker when only listeners can answer", () => {
    const card = alwaysListeningCard();
    expect(card.fallbackText).toContain("No @mention gadgets are available to you here.");
    expect(card.fallbackText).toContain("without an @mention");
  });

  it("says how many more there are of each once they don't all fit", () => {
    const card = gadgetHelpCard(manyGadgets("a"), undefined, manyGadgets("b"));
    expect(() => requireCardFits(card)).not.toThrow();
    const more = sections(card).map(([, text]) => Number(/\.\.\.and (\d+) more\.$/.exec(String(text))?.[1] ?? 0));
    const shown = sections(card).map(([, text]) => String(text).split("\n").filter(line => line.startsWith("- ")).length);
    expect(more.map((left, group) => left + shown[group])).toEqual([350, 350]);
    expect(more[1]).toBeGreaterThan(0);
  });
});

describe("gadgetHelpCard with more gadgets than fit in one message", () => {
  it("lists as many as fit, then how many more there are, with a short fallback", () => {
    const many = Array.from({ length: 400 }, (_, i) => {
      const displayName = `Gadget ${String(i).padStart(3, "0")} ${"x".repeat(29)}`;
      return { connectionId: `c${i}`, slug: displayName.toLowerCase().replaceAll(" ", "-"), displayName };
    });
    const card = gadgetHelpCard(many, "Which gadget is this for?");

    expect(() => requireCardFits(card)).not.toThrow();
    expect([...card.fallbackText].length).toBeLessThanOrEqual(200);
    const [list] = card.cardsV2[0].card.sections[0].widgets;
    if (!("textParagraph" in list)) throw new Error("Expected the list first.");
    const lines = list.textParagraph.text.split("\n");
    const shown = lines.length - 1;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(400);
    expect(lines.slice(0, shown)).toEqual(many.slice(0, shown).map(g => `- \`${g.slug}:\` ${g.displayName}`));
    expect(lines.at(-1)).toBe(`...and ${400 - shown} more.`);
    // As many as fit: the same card with one more line would not.
    const oneMore = [...many.slice(0, shown + 1).map(g => `- \`${g.slug}:\` ${g.displayName}`),
      `...and ${400 - shown - 1} more.`].join("\n");
    const json = JSON.stringify(card);
    const withOneMore = json.replace(JSON.stringify(list.textParagraph.text).slice(1, -1), JSON.stringify(oneMore).slice(1, -1));
    expect(withOneMore.length).toBeGreaterThan(32_000);
  });
});

describe("validatePostOptions", () => {
  it("trims a notice and links, normalizes URLs and drops an empty list", () => {
    expect(validatePostOptions(undefined)).toEqual({});
    expect(validatePostOptions({ links: [], fields: [] })).toEqual({});
    expect(validatePostOptions({ notice: "  As of 10:00 ", links: [{ label: " Open ", url: " https://Example.com " }] }))
      .toEqual({ notice: "As of 10:00", links: [{ label: "Open", url: "https://example.com/" }] });
  });

  it("trims a heading and fields, makes a field's line breaks \\n, and keeps details' text exactly", () => {
    expect(validatePostOptions({
      heading: { title: " Standup ", subtitle: " Room 4 ", icon: "clock" },
      fields: [{ label: " When ", value: ` Tue\r\n10:00\rsharp ${"x".repeat(480)} `, icon: "calendar" }],
      links: [{ label: "Bare", url: "https://example.com", icon: null, style: "borderless" }],
      details: { title: " Logs ", text: "    indented\n  code  " },
    })).toEqual({
      heading: { title: "Standup", subtitle: "Room 4", icon: "clock" },
      fields: [{ label: "When", value: `Tue\n10:00\nsharp ${"x".repeat(480)}`, icon: "calendar" }],
      links: [{ label: "Bare", url: "https://example.com/", icon: null, style: "borderless" }],
      details: { title: "Logs", text: "    indented\n  code  " },
    });
  });

  const iconError = "An icon must be one of open, calendar, doc, mail, link, code, issue, alert, check, clock, person, search.";
  const valueError = "A field's value must be 1 to 500 characters, with no control characters but line breaks.";
  it.each<[string, unknown, string]>([
    ["an empty notice", { notice: "  " }, "A notice must be 1 to 120 characters on one line."],
    ["a long notice", { notice: "x".repeat(121) }, "A notice must be 1 to 120 characters on one line."],
    ["a notice of two lines", { notice: "a\nb" }, "A notice must be 1 to 120 characters on one line."],
    ["a notice split by a line separator", { notice: "a\u2028b" }, "A notice must be 1 to 120 characters on one line."],
    ["a notice split by a paragraph separator", { notice: "a\u2029b" },
      "A notice must be 1 to 120 characters on one line."],
    ["links that are not a list", { links: "https://example.com" }, "links must be a list."],
    ["six links", { links: Array.from({ length: 6 }, () => ({ label: "a", url: "https://example.com" })) },
      "A message can have at most 5 links."],
    ["an empty label", { links: [{ label: "", url: "https://example.com" }] },
      "A link's label must be 1 to 60 characters on one line."],
    ["a label with a control character", { links: [{ label: "a\u0007", url: "https://example.com" }] },
      "A link's label must be 1 to 60 characters on one line."],
    ["a label split by a line separator", { links: [{ label: "a\u2028b", url: "https://example.com" }] },
      "A link's label must be 1 to 60 characters on one line."],
    ["a label split by a paragraph separator", { links: [{ label: "a\u2029b", url: "https://example.com" }] },
      "A link's label must be 1 to 60 characters on one line."],
    ["an http link", { links: [{ label: "a", url: "http://example.com" }] },
      "A link must be an https URL of at most 2048 characters."],
    ["a javascript: link", { links: [{ label: "a", url: "javascript:alert(1)" }] },
      "A link must be an https URL of at most 2048 characters."],
    ["a data: link", { links: [{ label: "a", url: "data:text/html,hi" }] },
      "A link must be an https URL of at most 2048 characters."],
    ["a long link", { links: [{ label: "a", url: `https://example.com/${"x".repeat(2048)}` }] },
      "A link must be an https URL of at most 2048 characters."],
    ["a link longer than that once percent-encoded",
      { links: [{ label: "a", url: `https://example.com/${"\u00e9".repeat(400)}` }] },
      "A link must be an https URL of at most 2048 characters."],
    ...["constructor", "toString", "__proto__", "hasOwnProperty", "open_in_new", "Open"].flatMap((name): [string, unknown, string][] => [
      [`a heading icon named ${name}`, { heading: { title: "a", icon: name } }, iconError],
      [`a field icon named ${name}`, { fields: [{ label: "a", value: "b", icon: name }] }, iconError],
      [`a link icon named ${name}`, { links: [{ label: "a", url: "https://example.com", icon: name }] }, iconError],
    ]),
    ["a link style Chat doesn't have", { links: [{ label: "a", url: "https://example.com", style: "primary" }] },
      "A link's style must be \"outlined\", \"filled\" or \"borderless\"."],
    ["a heading that is not an object", { heading: "Standup" }, "heading must be an object."],
    ["a heading with no title", { heading: { title: " " } }, "A heading's title must be 1 to 120 characters on one line."],
    ["a long heading title", { heading: { title: "x".repeat(121) } },
      "A heading's title must be 1 to 120 characters on one line."],
    ["a heading title of two lines", { heading: { title: "a\nb" } },
      "A heading's title must be 1 to 120 characters on one line."],
    ["an empty heading subtitle", { heading: { title: "a", subtitle: "" } },
      "A heading's subtitle must be 1 to 160 characters on one line."],
    ["a long heading subtitle", { heading: { title: "a", subtitle: "x".repeat(161) } },
      "A heading's subtitle must be 1 to 160 characters on one line."],
    ["a heading subtitle split by a paragraph separator", { heading: { title: "a", subtitle: "a\u2029b" } },
      "A heading's subtitle must be 1 to 160 characters on one line."],
    ["fields that are not a list", { fields: { label: "a", value: "b" } }, "fields must be a list."],
    ["eleven fields", { fields: Array.from({ length: 11 }, () => ({ label: "a", value: "b" })) },
      "A message can have at most 10 fields."],
    ["a field that is not an object", { fields: ["a: b"] }, "A field must be an object."],
    ["an empty field label", { fields: [{ label: "", value: "b" }] },
      "A field's label must be 1 to 60 characters on one line."],
    ["a long field label", { fields: [{ label: "x".repeat(61), value: "b" }] },
      "A field's label must be 1 to 60 characters on one line."],
    ["a field label of two lines", { fields: [{ label: "a\nb", value: "b" }] },
      "A field's label must be 1 to 60 characters on one line."],
    ["a field label split by a line separator", { fields: [{ label: "a\u2028b", value: "b" }] },
      "A field's label must be 1 to 60 characters on one line."],
    ...([
      ["an empty field value", " \n "],
      ["a field value that is not text", 5],
      ["a long field value", "x".repeat(501)],
      ["a field value with a control character", "a\u0007b"],
      ["a field value with a tab", "a\tb"],
      ["a field value split by a line separator", "a\u2028b"],
      ["a field value split by a paragraph separator", "a\u2029b"],
    ] as [string, unknown][]).map(([what, value]): [string, unknown, string] =>
      [what, { fields: [{ label: "a", value }] }, valueError]),
    ["details that are not an object", { details: "x" }, "details must be an object."],
    ["details with blank text", { details: { text: " \n " } }, "Details need some text."],
    ["details with no text", { details: { title: "Logs" } }, "Details need some text."],
    ["an empty details title", { details: { title: "", text: "x" } },
      "A details title must be 1 to 80 characters on one line."],
    ["a long details title", { details: { title: "x".repeat(81), text: "x" } },
      "A details title must be 1 to 80 characters on one line."],
    ["a details title of two lines", { details: { title: "a\nb", text: "x" } },
      "A details title must be 1 to 80 characters on one line."],
  ])("refuses %s", (_case, options, error) => {
    expect(() => validatePostOptions(options as never)).toThrow(error);
  });

  it("takes text at its limits counted by character and by byte, however its characters are encoded", () => {
    const emoji = "\u{1F600}";
    expect(validatePostOptions({
      notice: emoji.repeat(120), fields: [{ label: "a", value: emoji.repeat(500) }], details: { text: "\u00e9".repeat(16_000) },
    })).toEqual({
      notice: emoji.repeat(120), fields: [{ label: "a", value: emoji.repeat(500) }], details: { text: "\u00e9".repeat(16_000) },
    });
    expect(validatePostOptions({ details: { text: "x".repeat(32_000) } })).toEqual({ details: { text: "x".repeat(32_000) } });
    expect(() => validatePostOptions({ notice: emoji.repeat(121) })).toThrow("A notice must be 1 to 120 characters on one line.");
    expect(() => validatePostOptions({ fields: [{ label: "a", value: emoji.repeat(501) }] })).toThrow(valueError);
  });

  it("refuses text far too long without splitting it into characters", () => {
    const iterate = Object.getOwnPropertyDescriptor(String.prototype, Symbol.iterator)!;
    // oxlint-disable-next-line no-extend-native -- counts on a spread failing, and is restored below
    Object.defineProperty(String.prototype, Symbol.iterator, { ...iterate, value: () => {
      throw new Error("split into characters");
    } });
    try {
      expect(() => validatePostOptions({ notice: "x".repeat(1_000_000) }))
        .toThrow("A notice must be 1 to 120 characters on one line.");
      expect(() => validatePostOptions({ fields: [{ label: "a", value: "x".repeat(1_000_000) }] })).toThrow(valueError);
      expect(() => validatePostOptions({ details: { text: "x".repeat(32_001) } }))
        .toThrow("A Chat message must be at most 32000 bytes.");
    } finally {
      // oxlint-disable-next-line no-extend-native -- restores the original
      Object.defineProperty(String.prototype, Symbol.iterator, iterate);
    }
  });

  it("refuses a link or a field value far too long as given before normalizing it", () => {
    const canParse = vi.spyOn(URL, "canParse");
    const replace = vi.spyOn(String.prototype, "replace");
    try {
      expect(() => validatePostOptions({ links: [{ label: "Open", url: `https://e.example/${"a".repeat(2_100)}` }] }))
        .toThrow("A link must be an https URL of at most 2048 characters.");
      expect(canParse).not.toHaveBeenCalled();
      expect(() => validatePostOptions({ fields: [{ label: "a", value: "a\r\n".repeat(400) }] })).toThrow(valueError);
      expect(replace.mock.contexts.filter(context => String(context).length > 1_000)).toEqual([]);
    } finally {
      canParse.mockRestore();
      replace.mockRestore();
    }
    // A value within the limit once its CRLFs are line feeds is kept.
    expect(validatePostOptions({ fields: [{ label: "a", value: "a\r\n".repeat(250) }] }).fields![0].value)
      .toBe("a\n".repeat(250).trim());
  });
});

describe("requireCardFits", () => {
  it("refuses a card over Chat's 32,000-byte limit", () => {
    expect(() => requireCardFits(botReplyCard({ displayName: "Ping Bot", text: "x".repeat(31_000) }))).not.toThrow();
    expect(() => requireCardFits(botReplyCard({ displayName: "Ping Bot", text: "x".repeat(32_000) })))
      .toThrow("A Chat message must be at most 32000 bytes.");
  });

  it("counts the whole card, fields as escaped and details too, against that limit", () => {
    // Each within its own limits; together, with every "<" sent as "&lt;", over Chat's.
    const options = validatePostOptions({
      heading: { title: "Report" },
      fields: Array.from({ length: 10 }, (_, index) => ({ label: `F${index}`, value: "<".repeat(500) })),
      details: { text: "x".repeat(12_000) },
    });
    expect(() => requireCardFits(botReplyCard({ displayName: "Ping Bot", text: "", ...options, details: { text: "x" } })))
      .not.toThrow();
    expect(() => requireCardFits(botReplyCard({ displayName: "Ping Bot", text: "", ...options })))
      .toThrow("A Chat message must be at most 32000 bytes.");
  });
});

describe("workshopUrlFor", () => {
  it("takes https only, since Chat opens an http link as https", () => {
    const standalone = "https://gatekeeper-google.example.workers.dev";
    expect(workshopUrlFor("https://w.example", standalone)).toBe("https://w.example/");
    expect(workshopUrlFor("https://localhost:3000", standalone)).toBe("https://localhost:3000/");
    expect(workshopUrlFor("http://localhost:3000", standalone)).toBeUndefined();
    expect(workshopUrlFor("http://127.0.0.1:3000", standalone)).toBeUndefined();
    expect(workshopUrlFor("http://w.example", standalone)).toBeUndefined();
    expect(workshopUrlFor("javascript:alert(1)", standalone)).toBeUndefined();
    expect(workshopUrlFor(" ", standalone)).toBeUndefined();
    expect(workshopUrlFor(undefined, standalone)).toBeUndefined();
  });

  it("defaults to the origin of a gatekeeper the instance's router serves, which serves the Workshop too", () => {
    expect(workshopUrlFor(undefined, "https://os.example/gatekeeper/google")).toBe("https://os.example/");
    expect(workshopUrlFor(undefined, "http://localhost:8787/gatekeeper/google")).toBeUndefined();
    expect(workshopUrlFor("https://w.example", "https://os.example/gatekeeper/google")).toBe("https://w.example/");
    expect(workshopUrlFor(undefined, "https://os.example/other/google")).toBeUndefined();
  });
});

describe("escapeCardHtml", () => {
  it("escapes every character HTML gives meaning", () => {
    expect(escapeCardHtml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
  });
});

describe("a Chat bot reply waiting for approval", () => {
  it("reads as its card will once posted: text, notice, links", () => {
    const card = { displayName: "Ping Bot", ownerName: "Ada", notice: "As of 10:00",
      links: [{ label: "Open", url: "https://example.com/" }] };
    const pending = pendingMessageInfo(1, {
      type: "sendMessage", submittedAt: 0, spaceName: "spaces/AAAA", text: "**done**", requestId: "r", card,
    }, { id: "users/1", name: "Ada", type: "human" });

    // Sent by the app, not by its owner.
    expect(pending.sender).toBeUndefined();
    expect(pending.cards).toEqual(chatCardsFromRaw(botReplyCard({ ...card, ownerName: undefined, text: "**done**" })));
    expect(pending.cards).toEqual([{
      title: "Ping Bot", text: "**done**\nAs of 10:00",
      links: [{ label: "Open", url: "https://example.com/" }],
    }]);
  });
});

describe("a Chat bot reply with every card option, waiting for approval", () => {
  it("reads exactly as its card will once posted, blank text and all", () => {
    const card = {
      displayName: "Ping Bot", ownerName: "Ada",
      heading: { title: "Q3 <planning>", subtitle: "Tue 10:00", icon: "calendar" as const },
      fields: [{ label: "Where", value: "Room 4\nFloor 2", icon: "person" as const }],
      notice: "As of 10:00",
      links: [{ label: "Open event", url: "https://example.com/e", icon: "calendar" as const, style: "filled" as const }],
      details: { title: "Agenda", text: "    SELECT 1\n    FROM t" },
    };
    const pending = pendingMessageInfo(1, {
      type: "sendMessage", submittedAt: 0, spaceName: "spaces/AAAA", text: " ", requestId: "r", card,
    }, { id: "users/1", name: "Ada", type: "human" });

    expect(pending.text).toBe("");
    expect(pending.cards).toEqual(chatCardsFromRaw(botReplyCard({ ...card, ownerName: undefined, text: " " })));
    expect(pending.cards).toEqual([{
      title: "Ping Bot",
      text: [
        "<b>Q3 &lt;planning&gt;</b>", "Tue 10:00", "Where", "Room 4<br>Floor 2", "As of 10:00", "Agenda",
        "    SELECT 1\n    FROM t",
      ].join("\n"),
      links: [{ label: "Open event", url: "https://example.com/e" }],
    }]);
  });
});

describe("reading a card's paragraphs", () => {
  it("keeps a Markdown paragraph as written, indentation and all, and trims an HTML one", () => {
    expect(chatCardsFromRaw({ cardsV2: [{ card: { sections: [{ widgets: [
      { textParagraph: { text: "    code\n", textSyntax: "MARKDOWN" } },
      { textParagraph: { text: " \n ", textSyntax: "MARKDOWN" } },
      { textParagraph: { text: "  <b>html</b>  " } },
    ] }] } }] })).toEqual([{ text: "    code\n\n<b>html</b>", links: [] }]);
  });
});
