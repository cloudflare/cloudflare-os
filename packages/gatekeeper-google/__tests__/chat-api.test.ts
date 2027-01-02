import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatApi, MAX_CHAT_ATTACHMENT_BYTES, chatMessageInfoFromRaw, chatMessageParts, chatMessagesListFilter,
  chatMessagesSearchFilter, chatMembershipFromRaw, normalizeChatAttachments,
  chatSpaceId, chatSpaceIdFromReference, chatSpaceInfoFromRaw, chatSpaceNameFromIdOrUrl,
  chatSpacesListFilter, chatSpacesSearchQuery, chatThreadParts,
  chatUserName, validateChatEmoji, validateChatSpaceId,
} from "../src/chat-api";

// Every identifier below is interpolated into a request path or a filter string, so the checks
// have to happen before the value can reach Google, not after.
describe("Chat identifier validation", () => {
  it("accepts the documented resource name shapes", () => {
    expect(chatSpaceId("spaces/AAAA1234")).toBe("AAAA1234");
    expect(chatMessageParts("spaces/AAAA/messages/BBB.CCC"))
      .toEqual({ spaceId: "AAAA", messageId: "BBB.CCC" });
    expect(chatThreadParts("spaces/AAAA/threads/TTT"))
      .toEqual({ spaceId: "AAAA", threadId: "TTT" });
  });

  it.each([
    "spaces/../../evil",
    "spaces/AAAA/messages/BBB",
    "AAAA1234",
    "spaces/",
  ])("rejects %s as a space name", value => {
    expect(() => chatSpaceId(value)).toThrow();
  });

  it("rejects a space id that could escape its path segment", () => {
    expect(() => validateChatSpaceId("a/b")).toThrow(/Invalid Google Chat space ID/);
    expect(() => validateChatSpaceId("a b")).toThrow(/Invalid Google Chat space ID/);
  });

  // `.` and `..` pass the documented character set but are collapsed out of the URL path by the
  // fetch layer, so messages/.. would reach spaces.get instead of messages.get.
  it.each([".", ".."])("rejects the dot segment %s as an id", dots => {
    expect(() => chatMessageParts(`spaces/AAAA/messages/${dots}`)).toThrow(/Invalid Google Chat message ID/);
    expect(() => chatThreadParts(`spaces/AAAA/threads/${dots}`)).toThrow(/Invalid Google Chat thread ID/);
    expect(() => chatUserName(dots)).toThrow(/Invalid Google Chat user reference/);
  });

  it.each(["..", "a/..", "../../v1/spaces/X/messages/Y", "a/./b"])("refuses the attachment media name %s before fetching", async name => {
    const fetch = vi.fn(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetch);
    const api = new ChatApi(async () => "token");
    await expect(api.downloadAttachment(name)).rejects.toThrow(/Invalid Google Chat attachment/);
    expect(fetch).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(await api.downloadAttachment("a..b/c.d=="))).toBe("bytes");
  });

  it("normalizes a user reference given either way", () => {
    expect(chatUserName("users/123")).toBe("users/123");
    expect(chatUserName("person@example.com")).toBe("users/person@example.com");
    expect(() => chatUserName("users/a/b")).toThrow(/Invalid Google Chat user reference/);
  });

  // The reaction API takes a Unicode emoji or a custom-emoji resource; this gatekeeper offers
  // only the former, so a shortcode has to fail loudly rather than be posted as literal text.
  it("accepts a Unicode emoji and rejects a shortcode", () => {
    expect(validateChatEmoji("🎉")).toBe("🎉");
    expect(() => validateChatEmoji(":tada:")).toThrow(/Unicode emoji/);
    expect(() => validateChatEmoji('a" OR user.name = "users/me')).toThrow(/Invalid reaction/);
  });

  it("reads a conversation reference", () => {
    const dmLink = "https://chat.google.com/dm/pBt6ayAAAAE/HrpoFQHIJRc/HrpoFQHIJRc?cls=10";
    for (const [reference, id] of [
      ["spaces/AAAA1234", "AAAA1234"],
      ["https://chat.google.com/room/AAAA1234", "AAAA1234"],
      ["https://chat.google.com/dm/pBt6ayAAAAE?cls=11", "pBt6ayAAAAE"],
      [dmLink, "pBt6ayAAAAE"],
      ["  https://chat.google.com/room/AAAA1234/  ", "AAAA1234"],
      ["https://mail.google.com/chat/u/0/#chat/space/AAAA1234", "AAAA1234"],
      ["https://mail.google.com/mail/u/1/#chat/dm/pBt6ayAAAAE/HrpoFQHIJRc", "pBt6ayAAAAE"],
    ]) expect(chatSpaceIdFromReference(reference)).toBe(id);
    for (const reference of [
      "AAAA1234", "Project review", "https://example.com/room/AAAA", "http://chat.google.com/room/AAAA",
      "spaces/AAAA/threads/T", "https://chat.google.com/room/A%2FB",
      "https://mail.google.com/mail/u/0/#inbox", "https://mail.google.com/chat/u/0/#chat/home",
    ]) expect(chatSpaceIdFromReference(reference)).toBeUndefined();
    expect(chatSpaceNameFromIdOrUrl("AAAA1234")).toBe("spaces/AAAA1234");
    expect(chatSpaceNameFromIdOrUrl(dmLink)).toBe("spaces/pBt6ayAAAAE");
    expect(() => chatSpaceNameFromIdOrUrl("Project review")).toThrow(/Expected a Google Chat conversation/);
  });
});

describe("Chat filter construction", () => {
  it("filters a space listing by type", () => {
    expect(chatSpacesListFilter(["space", "directMessage"]))
      .toBe('spaceType = "SPACE" OR spaceType = "DIRECT_MESSAGE"');
    expect(chatSpacesListFilter([])).toBeUndefined();
    expect(chatSpacesListFilter(undefined)).toBeUndefined();
  });

  // Non-admin space search only ever matches named spaces, so the query always pins spaceType.
  it("builds a non-admin space search query", () => {
    expect(chatSpacesSearchQuery("Project review"))
      .toBe('spaceType = "SPACE" AND displayName:"Project review"');
    expect(() => chatSpacesSearchQuery("   ")).toThrow(/display name/);
  });

  it("builds a message list filter from the time window and thread", () => {
    expect(chatMessagesListFilter({
      since: new Date("2024-01-01T00:00:00Z"),
      before: new Date("2024-02-01T00:00:00Z"),
      threadName: "spaces/AAAA/threads/TTT",
    })).toBe(
      'createTime > "2023-12-31T23:59:59.999Z" AND createTime < "2024-02-01T00:00:00.000Z" AND ' +
      "thread.name = spaces/AAAA/threads/TTT");
    expect(chatMessagesListFilter({})).toBeUndefined();
  });

  it("combines every message search field with AND", () => {
    expect(chatMessagesSearchFilter({
      text: "quarterly report",
      spaceIds: ["spaces/AAAA", "spaces/BBBB"],
      senders: ["users/123", "person@example.com"],
      mentions: ["users/456"],
      since: new Date("2024-03-01T00:00:00Z"),
      unreadOnly: true,
      hasAttachment: true,
      hasLink: true,
    })).toBe(
      '"quarterly" AND "report" AND (space.name = "spaces/AAAA" OR space.name = "spaces/BBBB") AND ' +
      '(sender.name = "users/123" OR sender.name = "users/person@example.com") AND ' +
      '(annotations.user_mentions.user.name:"users/456") AND ' +
      'createTime >= "2024-03-01T00:00:00.000Z" AND is_unread() AND attachment:* AND has_link()');
  });

  // Search text is caller-supplied prose. Quoting each keyword is what keeps a stray quote or
  // backslash from ending the phrase and starting a second filter term.
  it("treats words and quoted phrases as separate keywords", () => {
    expect(chatMessagesSearchFilter({ text: 'budget "Q3 plan" C:\\temp' }))
      .toBe('"budget" AND "Q3 plan" AND "C:\\\\temp"');
    expect(() => chatMessagesSearchFilter({ text: 'say "hi' })).toThrow(/unmatched double quote/);
    expect(() => chatMessagesSearchFilter({ text: '  ""  ' })).toThrow(/at least one filter/);
  });

  // Google documents the caller alias unquoted, and rejects mixing AND with OR on this field.
  it("filters for messages that mention the caller", () => {
    expect(chatMessagesSearchFilter({ mentionsMe: true }))
      .toBe("annotations.user_mentions.user.name:users/me");
    expect(chatMessagesSearchFilter({ mentions: ["me", "users/1"] })).toBe(
      '(annotations.user_mentions.user.name:users/me OR annotations.user_mentions.user.name:"users/1")');
    expect(() => chatMessagesSearchFilter({ mentionsMe: true, mentions: ["users/1"] }))
      .toThrow(/not both/);
  });

  it("refuses a message search with nothing to filter on", () => {
    expect(() => chatMessagesSearchFilter({})).toThrow(/at least one filter/);
  });
});

describe("Chat response mapping", () => {
  it("maps a space, treating the epoch Google reports for an unset time as absent", () => {
    expect(chatSpaceInfoFromRaw({
      name: "spaces/AAAA",
      displayName: "Project",
      spaceType: "SPACE",
      spaceThreadingState: "THREADED_MESSAGES",
      spaceUri: "https://chat.google.com/room/AAAA",
      spaceDetails: { description: "Planning" },
      createTime: "2024-01-01T00:00:00Z",
      lastActiveTime: "1970-01-01T00:00:00Z",
      membershipCount: { joinedDirectHumanUserCount: 7 },
    })).toEqual({
      id: "spaces/AAAA",
      name: "Project",
      url: "https://chat.google.com/room/AAAA",
      type: "space",
      supportsThreads: true,
      description: "Planning",
      createdAt: new Date("2024-01-01T00:00:00Z"),
      memberCount: 7,
    });
  });

  it("maps a message with attachments and reactions", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      sender: { name: "users/123", displayName: "Ada", type: "HUMAN" },
      createTime: "2024-01-02T03:04:05Z",
      text: "hello",
      thread: { name: "spaces/AAAA/threads/TTT" },
      space: { name: "spaces/AAAA" },
      threadReply: true,
      attachment: [{
        name: "spaces/AAAA/messages/BBB/attachments/CCC",
        contentName: "notes.pdf",
        contentType: "application/pdf",
        source: "UPLOADED_CONTENT",
        attachmentDataRef: { resourceName: "media/xyz" },
      }],
      emojiReactionSummaries: [{ emoji: { unicode: "🎉" }, reactionCount: 2 }],
    });
    expect(info).toMatchObject({
      id: "spaces/AAAA/messages/BBB",
      spaceId: "spaces/AAAA",
      threadId: "spaces/AAAA/threads/TTT",
      sender: { id: "users/123", name: "Ada", type: "human" },
      text: "hello",
      isReply: true,
      reactions: [{ emoji: "🎉", count: 2 }],
    });
    expect(info.attachments).toEqual([{
      id: "spaces/AAAA/messages/BBB/attachments/CCC",
      filename: "notes.pdf",
      mimeType: "application/pdf",
      source: "uploaded",
      readable: true,
    }]);
  });

  it("keeps a message's link URLs in formattedText, falling back to its plain text", () => {
    const message = { name: "spaces/AAAA/messages/BBB", createTime: "2024-01-02T03:04:05Z" };
    expect(chatMessageInfoFromRaw({
      ...message,
      text: "Review logfwdr (AIG-1646)",
      formattedText: "Review <https://gitlab.example/mr/1|logfwdr> (<https://jira.example/AIG-1646|AIG-1646>)",
    })).toMatchObject({
      text: "Review logfwdr (AIG-1646)",
      formattedText: "Review <https://gitlab.example/mr/1|logfwdr> (<https://jira.example/AIG-1646|AIG-1646>)",
    });
    expect(chatMessageInfoFromRaw({ ...message, text: "hello" }).formattedText).toBe("hello");
    expect(chatMessageInfoFromRaw(message).formattedText).toBe("");
  });

  // A reply that quotes says what it answers only in the quote, which neither text form carries.
  it("maps the message a reply quotes from Chat's snapshot of it", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      text: "Yes, Thursday works",
      quotedMessageMetadata: {
        name: "spaces/AAAA/messages/AAA",
        quoteType: "REPLY",
        quotedMessageSnapshot: { sender: "Ada Lovelace", text: "Can we ship on Thursday?" },
      },
    });
    expect(info.text).toBe("Yes, Thursday works");
    expect(info.formattedText).toBe("Yes, Thursday works");
    expect(info.quotedMessage).toEqual({
      id: "spaces/AAAA/messages/AAA", senderName: "Ada Lovelace", text: "Can we ship on Thursday?",
    });
  });

  it("marks a forwarded message, whose own text may be empty", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      quotedMessageMetadata: {
        name: "spaces/OTHER/messages/CCC",
        quoteType: "FORWARD",
        quotedMessageSnapshot: { sender: "Grace Hopper", text: "The build is green" },
      },
    });
    expect(info.text).toBe("");
    expect(info.quotedMessage).toEqual({
      id: "spaces/OTHER/messages/CCC", senderName: "Grace Hopper", text: "The build is green", forwarded: true,
    });
  });

  it("keeps a quote Chat returns without a snapshot, and reports none without a quoted name", () => {
    const message = { name: "spaces/AAAA/messages/BBB", createTime: "2024-01-02T03:04:05Z", text: "hi" };
    expect(chatMessageInfoFromRaw({
      ...message, quotedMessageMetadata: { name: "spaces/AAAA/messages/AAA" },
    }).quotedMessage).toEqual({ id: "spaces/AAAA/messages/AAA" });
    expect(chatMessageInfoFromRaw({
      ...message, quotedMessageMetadata: { quotedMessageSnapshot: { text: "orphan" } },
    })).not.toHaveProperty("quotedMessage");
    expect(chatMessageInfoFromRaw(message)).not.toHaveProperty("quotedMessage");
  });

  // Alert and bot messages put their details and links in cards, which neither text form carries.
  it("maps a Chat app's cardsV2 next to its unchanged text", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      sender: { name: "users/app", displayName: "Alerts", type: "BOT" },
      createTime: "2024-01-02T03:04:05Z",
      text: "*firing*: example-service error rate",
      formattedText: "*firing*: example-service error rate",
      cardsV2: [{
        cardId: "alert",
        card: {
          header: { title: "example-service-errors is firing", subtitle: "severity: warning" },
          sections: [{
            header: "Details",
            widgets: [
              { decoratedText: { topLabel: "Started", text: "<b>Start:</b> 2024-01-02 03:00:00Z" } },
              {
                textParagraph: {
                  text: "**cluster:** `test-cluster`<br>**Description:** 4 errors/sec",
                  textSyntax: "MARKDOWN",
                },
              },
              {
                buttonList: {
                  buttons: [
                    { text: "Runbook", onClick: { openLink: { url: "https://example.com/runbook" } } },
                    { text: "Silence", onClick: { action: { function: "silence" } } },
                    {
                      text: "More",
                      onClick: {
                        overflowMenu: {
                          items: [
                            { text: "Dashboard", onClick: { openLink: { url: "https://example.com/dash" } } },
                            { text: "Retired", disabled: true, onClick: { openLink: { url: "https://example.com/retired" } } },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }],
          fixedFooter: { primaryButton: { text: "Open", onClick: { openLink: { url: "https://example.com/open" } } } },
        },
      }],
    });
    expect(info.text).toBe("*firing*: example-service error rate");
    expect(info.formattedText).toBe("*firing*: example-service error rate");
    expect(info.cards).toEqual([{
      title: "example-service-errors is firing",
      subtitle: "severity: warning",
      text: [
        "Details",
        "Started",
        "<b>Start:</b> 2024-01-02 03:00:00Z",
        "**cluster:** `test-cluster`<br>**Description:** 4 errors/sec",
      ].join("\n"),
      links: [
        { label: "Runbook", url: "https://example.com/runbook" },
        { label: "Dashboard", url: "https://example.com/dash" },
        { label: "Open", url: "https://example.com/open" },
      ],
    }]);
  });

  it("maps a card-only message, legacy cards included", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      cardsV2: [{ card: { sections: [{ widgets: [{ textParagraph: { text: "Build passed" } }] }] } }],
      cards: [{
        header: { title: "Legacy" },
        sections: [{
          widgets: [
            { keyValue: { topLabel: "Job", content: "deploy", onClick: { openLink: { url: "https://example.com/job" } } } },
            { buttons: [
              { textButton: { text: "Logs", onClick: { openLink: { url: "https://example.com/logs" } } } },
              { imageButton: { name: "Help", onClick: { openLink: { url: "https://example.com/help" } } } },
            ] },
          ],
        }],
        cardActions: [{ actionLabel: "Settings", onClick: { openLink: { url: "https://example.com/settings" } } }],
      }],
    });
    expect(info).toMatchObject({ text: "", formattedText: "" });
    expect(info.cards).toEqual([
      { text: "Build passed", links: [] },
      {
        title: "Legacy",
        text: "Job\ndeploy",
        links: [
          { label: "deploy", url: "https://example.com/job" },
          { label: "Logs", url: "https://example.com/logs" },
          { label: "Help", url: "https://example.com/help" },
          { label: "Settings", url: "https://example.com/settings" },
        ],
      },
    ]);
  });

  // An app's "View incident" or "Open runbook" button sits under the message, outside any card.
  it("maps the links of the buttons under a message, dropping actions, non-web links and disabled buttons", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      sender: { name: "users/app", displayName: "Alerts", type: "BOT" },
      createTime: "2024-01-02T03:04:05Z",
      text: "Deploy finished",
      accessoryWidgets: [
        {
          buttonList: {
            buttons: [
              { text: "View deploy", onClick: { openLink: { url: "https://example.com/deploy/1" } } },
              { text: "Roll back", onClick: { action: { function: "rollback" } } },
              { text: "Approve", disabled: true, onClick: { openLink: { url: "https://example.com/approve" } } },
              { text: "Script", onClick: { openLink: { url: "javascript:alert(1)" } } },
              { altText: "Logs", icon: { materialIcon: { name: "list" } }, onClick: { openLink: { url: "http://example.com/logs" } } },
            ],
          },
        },
        "not a widget",
        { columns: { columnItems: [{ widgets: [{ buttonList: { buttons: [
          { text: "Nested", onClick: { openLink: { url: "https://example.com/nested" } } },
        ] } }] }] } },
      ] as unknown[],
    });
    expect(info.buttons).toEqual([
      { label: "View deploy", url: "https://example.com/deploy/1" },
      { label: "Logs", url: "http://example.com/logs" },
    ]);
    expect(info.cards).toEqual([]);
    expect(info.text).toBe("Deploy finished");
  });

  it("gives a message without accessory widgets, or with malformed ones, no buttons", () => {
    const message = { name: "spaces/AAAA/messages/BBB", createTime: "2024-01-02T03:04:05Z", text: "hello" };
    expect(chatMessageInfoFromRaw(message).buttons).toEqual([]);
    expect(chatMessageInfoFromRaw({
      ...message, accessoryWidgets: "not a list" as unknown as unknown[],
    }).buttons).toEqual([]);
  });

  it("gives an ordinary message no cards", () => {
    expect(chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB", createTime: "2024-01-02T03:04:05Z", text: "hello",
    }).cards).toEqual([]);
  });

  // Card payloads are app-authored: unknown widgets, inputs, malformed fields and non-web links
  // must be skipped without failing the read or leaking anything that could act on a click.
  it("skips unsupported, malformed, and non-web card content", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      cardsV2: [
        { card: { sections: [{ widgets: [{ textInput: { label: "Reason", name: "reason" } }, { divider: {} }] }] } },
        { card: "not a card" },
        {},
        {
          card: {
            header: { title: 42 },
            sections: [
              "bad section",
              {
                widgets: [
                  null,
                  { futureWidget: { text: "unknown" } },
                  { selectionInput: { label: "Pick", items: [{ text: "a", value: "a" }] } },
                  { textParagraph: { text: { nested: true } } },
                  { textParagraph: { text: "kept" } },
                  { buttonList: { buttons: [
                    { text: "Script", onClick: { openLink: { url: "javascript:alert(1)" } } },
                    { text: "Relative", onClick: { openLink: { url: "/runbook" } } },
                    { text: "Mail", onClick: { openLink: { url: "mailto:a@example.com" } } },
                    { text: "Bad", onClick: { openLink: { url: 7 } } },
                    { onClick: { openLink: { url: "http://example.com/unlabeled" } } },
                  ] } },
                  { image: { imageUrl: "https://example.com/i.png", altText: "Graph" } },
                ],
              },
            ],
          },
        },
      ],
      cards: "not a list" as unknown as unknown[],
    });
    expect(info.cards).toEqual([{
      text: "kept",
      links: [{ url: "http://example.com/unlabeled" }],
    }]);
  });

  it("reads grid, chip, column, and carousel content one level deep", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      cardsV2: [{
        card: {
          sections: [{
            widgets: [
              { grid: { title: "Hosts", items: [{ title: "host-1", subtitle: "up" }] } },
              { chipList: { chips: [
                { label: "Docs", onClick: { openLink: { url: "https://example.com/docs" } } },
                { label: "Archive", disabled: true, onClick: { openLink: { url: "https://example.com/archive" } } },
                // Does nothing on a click: text the card shows, as a Chat bot reply's notice is.
                { label: "As of 10:00", disabled: true },
              ] } },
              { columns: { columnItems: [{ widgets: [
                { textParagraph: { text: "left" } },
                { columns: { columnItems: [{ widgets: [{ textParagraph: { text: "too deep" } }] }] } },
              ] }] } },
              { carousel: { carouselCards: [{
                widgets: [{ textParagraph: { text: "slide" } }],
                footerWidgets: [{ buttonList: { buttons: [
                  { text: "Next", onClick: { openLink: { url: "https://example.com/next" } } },
                ] } }],
              }] } },
            ],
          }],
        },
      }],
    });
    expect(info.cards).toEqual([{
      text: "Hosts\nhost-1\nup\nAs of 10:00\nleft\nslide",
      links: [
        { label: "Docs", url: "https://example.com/docs" },
        { label: "Next", url: "https://example.com/next" },
      ],
    }]);
  });

  it.each([
    ["SPACE", "THREADED_MESSAGES", true],
    ["SPACE", "GROUPED_MESSAGES", true],
    ["SPACE", "UNTHREADED_MESSAGES", false],
    ["SPACE", undefined, false],
    ["DIRECT_MESSAGE", "THREADED_MESSAGES", true],
    ["DIRECT_MESSAGE", "UNTHREADED_MESSAGES", false],
    ["GROUP_CHAT", "THREADED_MESSAGES", true],
  ])("reports API thread support for %s / %s", (spaceType, spaceThreadingState, supported) => {
    expect(chatSpaceInfoFromRaw({name: "spaces/AAAA", spaceType, spaceThreadingState})
      .supportsThreads).toBe(supported);
  });

  it("reports thread support for a DM with an app that keeps conversations in threads", () => {
    expect(chatSpaceInfoFromRaw({name: "spaces/DM", spaceType: "DIRECT_MESSAGE", sessionState: "THREAD"}).supportsThreads)
      .toBe(true);
  });

  // A Drive-backed attachment has no Chat media reference, so it must never be advertised as
  // readable through this gatekeeper.
  it("marks a Drive attachment unreadable", () => {
    const info = chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      attachment: [{
        contentName: "sheet",
        contentType: "application/vnd.google-apps.spreadsheet",
        source: "DRIVE_FILE",
        driveDataRef: { driveFileId: "FILE1" },
      }],
    });
    expect(info.attachments[0]).toMatchObject({
      source: "drive", driveFileId: "FILE1", readable: false,
    });
  });

  it("lists each mentioned user once", () => {
    const mention = (name: string, displayName: string, type: string, kind: string) =>
      ({ type: "USER_MENTION", userMention: { user: { name, displayName, type }, type: kind } });
    expect(chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      annotations: [
        mention("users/1", "Ada", "HUMAN", "MENTION"),
        mention("users/2", "Bot", "BOT", "ADD"),
        mention("users/1", "Ada", "HUMAN", "MENTION"),
        { type: "SLASH_COMMAND" },
      ],
    }).mentions).toEqual([
      { id: "users/1", name: "Ada", type: "human" },
      { id: "users/2", name: "Bot", type: "app" },
    ]);
  });

  it("refuses a deleted message", () => {
    expect(() => chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/BBB",
      createTime: "2024-01-02T03:04:05Z",
      text: "meeting at noon",
      deletionMetadata: { deletionType: "CREATOR" },
    })).toThrow(/has been deleted/);
  });

  it("rejects app-authored private messages", () => {
    expect(() => chatMessageInfoFromRaw({
      name: "spaces/AAAA/messages/PRIVATE",
      createTime: "2024-01-02T03:04:05Z",
      text: "only one space member may see this",
      privateMessageViewer: { name: "users/123" },
    })).toThrow(/not available through this connection/);
  });

  it("maps user and group memberships with their roles", () => {
    const id = "spaces/AAAA/members/111";
    expect(chatMembershipFromRaw({
      name: id,
      state: "JOINED",
      role: "ROLE_MANAGER",
      member: { name: "users/123", displayName: "Ada", type: "HUMAN" },
    })).toEqual({
      id, state: "joined", role: "manager", kind: "user",
      user: { id: "users/123", name: "Ada", type: "human" },
    });
    expect(chatMembershipFromRaw({
      name: id, state: "INVITED", role: "ROLE_ASSISTANT_MANAGER", groupMember: { name: "groups/eng" },
    })).toEqual({ id, state: "invited", role: "assistantManager", kind: "group", groupId: "groups/eng" });
    expect(chatMembershipFromRaw({ name: id })).toBeUndefined();
  });
});

describe("Chat provider error handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubResponse(status: number, body: unknown): ChatApi {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify(body), { status }));
    return new ChatApi(async () => "token");
  }

  it("enforces half-open windows and thread scope even if the provider ignores its filters", async () => {
    const since = new Date("2024-01-01T00:00:00Z");
    const before = new Date("2024-01-02T00:00:00Z");
    const threadName = "spaces/AAAA/threads/TTT";
    const messages = [
      {name: "spaces/AAAA/messages/early", createTime: new Date(+since - 1).toISOString()},
      {name: "spaces/AAAA/messages/start", createTime: since.toISOString()},
      {name: "spaces/AAAA/messages/end", createTime: before.toISOString()},
      {name: "spaces/AAAA/messages/sibling", createTime: since.toISOString(), thread: {name: "spaces/AAAA/threads/OTHER"}},
      {name: "spaces/OTHER/messages/foreign", createTime: since.toISOString()},
      {name: "spaces/AAAA/messages/gone", createTime: since.toISOString(), deleteTime: since.toISOString()},
    ].map(message => ({thread: {name: threadName}, ...message}));
    const api = stubResponse(200, {messages, nextPageToken: "next"});
    const page = await api.listMessages("spaces/AAAA", {since, before, threadName});
    expect(page.items.map(message => message.id)).toEqual(["spaces/AAAA/messages/start"]);
    expect(page.nextPageToken).toBe("next");
    await expect(api.listMessages("spaces/AAAA", {since: before, before: since}))
      .rejects.toThrow(/since must be earlier/);
    await expect(api.listMessages("spaces/AAAA", {threadName: "spaces/OTHER/threads/TTT"}))
      .rejects.toThrow(/different conversation/);
  });

  // Google answers a lookup that names no real account with 400, not 404. Both are the same
  // negative answer to "is there a DM / membership for X?", so both must map to null — a caller
  // following the documented contract would otherwise crash on the most common probe.
  it("answers null for a user reference that names no account", async () => {
    const api = stubResponse(400, { error: { status: "INVALID_ARGUMENT" } });
    expect(await api.findDirectMessage("nobody@example.com")).toBeNull();
    expect(await api.getMembership("spaces/AAAA", "nobody@example.com")).toBeNull();
  });

  it.each([
    { state: "JOINED", joined: true },
    { state: "MEMBERSHIP_STATE_UNSPECIFIED", joined: false },
    { state: undefined, joined: false },
    { state: "INVITED", joined: false },
  ])("takes a membership stating $state as joined only when it says JOINED", async ({ state, joined }) => {
    const api = stubResponse(200, { name: "spaces/AAAA/members/111", ...(state ? { state } : {}) });
    expect(await api.isJoinedMember("spaces/AAAA", "users/111")).toBe(joined);
  });

  it("takes no membership as not joined, and fails on any other refusal", async () => {
    await expect(stubResponse(404, { error: { status: "NOT_FOUND" } }).isJoinedMember("spaces/AAAA", "users/111"))
      .resolves.toBe(false);
    await expect(stubResponse(403, { error: { status: "PERMISSION_DENIED" } }).isJoinedMember("spaces/AAAA", "users/111"))
      .rejects.toThrow(/members.get failed/);
  });

  it("batches People profile names, matching aliased responses by the requested name", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      requests.push(input);
      return new Response(JSON.stringify({ responses: [
        { requestedResourceName: "people/123", person: { resourceName: "people/c999", names: [
          { displayName: "Al" }, { displayName: " Alice Smith ", metadata: { primary: true } },
        ] } },
        { requestedResourceName: "people/456", httpStatusCode: 404 },
        { requestedResourceName: "people/789", person: { names: [{ displayName: "Bob" }] } },
      ] }));
    });
    const api = new ChatApi(async () => "token");
    expect(await api.profileNames(["users/123", "users/456", "users/app"]))
      .toEqual(new Map([["users/123", "Alice Smith"]]));
    const url = new URL(requests[0]);
    expect(url.pathname).toBe("/v1/people:batchGet");
    expect(url.searchParams.getAll("resourceNames")).toEqual(["people/123", "people/456"]);
    expect(await api.profileNames(["users/app"])).toEqual(new Map());
    expect(requests).toHaveLength(1);
    expect(await stubResponse(403, {}).profileNames(["users/123"])).toEqual(new Map());
  });

  // Chat error prose can quote message text back, so only the closed google.rpc code enum may
  // travel — a fabricated status string must not reach the error message.
  it("surfaces the canonical rpc code and nothing else from an error body", async () => {
    await expect(stubResponse(400, { error: { status: "FAILED_PRECONDITION" } })
      .getMessage("spaces/AAAA/messages/BBB"))
      .rejects.toThrow(/messages\.get failed \[http=400 FAILED_PRECONDITION\]/);
    await expect(stubResponse(400, { error: { status: "user text could leak here" } })
      .getMessage("spaces/AAAA/messages/BBB"))
      .rejects.toThrow(/messages\.get failed \[http=400\]$/);
  });
});

const file = (filename: string, mimeType = "image/png", content = new ArrayBuffer(4)) =>
  ({ filename, mimeType, content });

describe("Chat attachments", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts ordinary files, lowercasing their media type", () => {
    expect(normalizeChatAttachments([file("a.bin", `${"a".repeat(127)}/${"b".repeat(127)}`)])).toHaveLength(1);
    expect(normalizeChatAttachments([file("Release impact.png", "Image/PNG"), file("report.pdf", "application/pdf")]))
      .toMatchObject([{ filename: "Release impact.png", mimeType: "image/png" }, { mimeType: "application/pdf" }]);
    expect(normalizeChatAttachments([file("x.png", "image/png", new ArrayBuffer(MAX_CHAT_ATTACHMENT_BYTES))]))
      .toHaveLength(1);
  });

  // The filename reaches Google Chat's UI and the media type a multipart header.
  it.each([
    ["a path", file("../report.png"), /filename/],
    ["a Windows path", file("C:\\report.png"), /filename/],
    ["a blank name", file("  "), /filename/],
    ["a disguised extension", file("report\u202Egnp.exe"), /filename/],
    ["a line break", file("report\n.png"), /filename/],
    ["an overlong name", file(`${"a".repeat(252)}.png`), /filename/],
    ["media type parameters", file("a.txt", "text/plain; charset=utf-8"), /mimeType/],
    ["a header injection", file("a.png", "image/png\r\nX-Evil: 1"), /mimeType/],
    ["a bare type", file("a.png", "image"), /mimeType/],
    ["an overlong media type", file("a.png", `image/${"x".repeat(128)}`), /127 characters/],
    ["a file over the limit", file("a.png", "image/png", new ArrayBuffer(MAX_CHAT_ATTACHMENT_BYTES + 1)), /larger than/],
  ])("refuses %s", (_case, input, message) => {
    expect(() => normalizeChatAttachments([input])).toThrow(message);
  });

  it("refuses more than ten files, or more than 20 MiB in all", () => {
    expect(() => normalizeChatAttachments(Array.from({ length: 11 }, (_, index) => file(`${index}.png`))))
      .toThrow(/at most 10 files/);
    const largest = file("a.png", "image/png", new ArrayBuffer(MAX_CHAT_ATTACHMENT_BYTES));
    expect(normalizeChatAttachments([largest, largest])).toHaveLength(2);
    expect(() => normalizeChatAttachments([largest, largest, file("b.png")]))
      .toThrow(/total at most 20971520 bytes/);
  });

  it("uploads a file as a multipart request naming it, and returns the reference to attach", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        attachmentDataRef: { resourceName: "media-1", attachmentUploadToken: "token-1", extra: "dropped" },
      }));
    });
    const api = new ChatApi(async () => "token");
    const content = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00, 0xff]);
    expect(await api.uploadAttachment("spaces/AAAA", { filename: "impact \"v2\".png", mimeType: "image/png", content }))
      .toEqual({ resourceName: "media-1", attachmentUploadToken: "token-1" });

    const [{ url, init }] = requests;
    expect(url).toBe("https://chat.googleapis.com/upload/v1/spaces/AAAA/attachments:upload?uploadType=multipart");
    expect(init.method).toBe("POST");
    const boundary = /^multipart\/related; boundary=(.+)$/.exec(new Headers(init.headers).get("Content-Type")!)![1];
    const body = init.body as Uint8Array;
    const text = Array.from(body, byte => String.fromCharCode(byte)).join("");
    const parts = text.split(`--${boundary}`);
    expect(parts.at(-1)).toBe("--\r\n");
    expect(parts[1]).toBe(`\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ filename: "impact \"v2\".png" })}\r\n`);
    const media = parts[2];
    expect(media.startsWith("\r\nContent-Type: image/png\r\n\r\n")).toBe(true);
    // The exact bytes, high and NUL bytes included, sit between the part header and the closing CRLF.
    const start = body.length - `\r\n--${boundary}--\r\n`.length - content.length;
    expect([...body.subarray(start, start + content.length)]).toEqual([...content]);
  });

  it("refuses an upload response that names no attachment", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ attachmentDataRef: {} })));
    await expect(new ChatApi(async () => "token").uploadAttachment("spaces/AAAA",
      { filename: "a.png", mimeType: "image/png", content: new Uint8Array(1) }))
      .rejects.toThrow(/did not return a reference/);
  });

  it("creates a message carrying uploaded files, with no text when it has none", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return new Response(JSON.stringify({ name: "spaces/AAAA/messages/M1" }));
    });
    const api = new ChatApi(async () => "token");
    const ref = { resourceName: "media-1", attachmentUploadToken: "token-1" };
    await api.createMessage("spaces/AAAA", { text: "", attachments: [ref] });
    await api.createMessage("spaces/AAAA", { text: "Impact report", attachments: [ref] });
    await api.createMessage("spaces/AAAA", { text: "Plain" });
    expect(bodies).toEqual([
      { attachment: [{ attachmentDataRef: ref }] },
      { text: "Impact report", attachment: [{ attachmentDataRef: ref }] },
      { text: "Plain" },
    ]);
  });
});
