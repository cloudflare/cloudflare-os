import {afterEach, describe, expect, it, vi} from "vitest";
import {buildEncodedEmail, GmailApi, GmailApiError, parseMimeMessage, usableGmailSendAs} from "../src/google-api";
import {chooseSender, headerAddresses, type GmailSendAs} from "../src/gmail-send-as";

const api = () => new GmailApi("me@example.com", async () => "token");

const SEND_AS: GmailSendAs[] = [
  {address: "me@example.com", isPrimary: true, isDefault: false, treatAsAlias: true},
  {address: "team@example.com", displayName: "Team \"Ops\"", replyToAddress: "help@example.com",
    isPrimary: false, isDefault: false, treatAsAlias: true},
  {address: "default@example.com", isPrimary: false, isDefault: true, treatAsAlias: true},
  {address: "boss@example.com", isPrimary: false, isDefault: false, treatAsAlias: false},
];

afterEach(() => vi.unstubAllGlobals());

describe("usableGmailSendAs", () => {
  it("keeps the primary and accepted aliases, and drops pending, unspecified and malformed ones", () => {
    expect(usableGmailSendAs({sendAs: [
      {sendAsEmail: "me@example.com", isPrimary: true, isDefault: true, displayName: ""},
      {sendAsEmail: "team@example.com", verificationStatus: "accepted", displayName: " Team ",
        replyToAddress: "help@example.com"},
      {sendAsEmail: "pending@example.com", verificationStatus: "pending"},
      {sendAsEmail: "unspecified@example.com", verificationStatus: "verificationStatusUnspecified"},
      {sendAsEmail: "TEAM@example.com", verificationStatus: "accepted"},
      {sendAsEmail: "not an address", verificationStatus: "accepted"},
      {verificationStatus: "accepted"},
      {sendAsEmail: "bad-reply@example.com", verificationStatus: "accepted", replyToAddress: "nope",
        displayName: "Bad\r\nBcc: x@example.com"},
    ]}, "me@example.com")).toEqual([
      {address: "me@example.com", isPrimary: true, isDefault: true, treatAsAlias: true},
      {address: "team@example.com", displayName: "Team", replyToAddress: "help@example.com",
        isPrimary: false, isDefault: false, treatAsAlias: true},
      {address: "bad-reply@example.com", isPrimary: false, isDefault: false, treatAsAlias: true},
    ]);
  });

  it("gives a nameless alias the primary's name, and keeps Treat as an alias", () => {
    expect(usableGmailSendAs({sendAs: [
      {sendAsEmail: "me@example.com", isPrimary: true, displayName: "Me Person"},
      {sendAsEmail: "team@example.com", verificationStatus: "accepted", treatAsAlias: true},
      {sendAsEmail: "boss@example.com", verificationStatus: "accepted", displayName: "Boss", treatAsAlias: false},
    ]}, "me@example.com")).toEqual([
      {address: "me@example.com", displayName: "Me Person", isPrimary: true, isDefault: false, treatAsAlias: true},
      {address: "team@example.com", displayName: "Me Person", isPrimary: false, isDefault: false, treatAsAlias: true},
      {address: "boss@example.com", displayName: "Boss", isPrimary: false, isDefault: false, treatAsAlias: false},
    ]);
  });

  it("always includes the primary address", () => {
    expect(usableGmailSendAs({}, "me@example.com"))
      .toEqual([{address: "me@example.com", isPrimary: true, isDefault: false, treatAsAlias: true}]);
    expect(usableGmailSendAs({sendAs: [{sendAsEmail: "me@example.com", verificationStatus: "accepted"}]},
      "me@example.com")).toEqual([{address: "me@example.com", isPrimary: true, isDefault: false, treatAsAlias: true}]);
    expect(() => usableGmailSendAs({sendAs: "x"}, "me@example.com")).toThrow(/invalid response/);
  });

  it("reads the list from users.settings.sendAs and reports a failure by operation", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      calls.push(input);
      return calls.length === 1
        ? Response.json({sendAs: [{sendAsEmail: "me@example.com", isPrimary: true}]})
        : Response.json({error: {code: 403}}, {status: 403});
    });
    await expect(api().listSendAs()).resolves.toEqual([
      {address: "me@example.com", isPrimary: true, isDefault: false, treatAsAlias: true},
    ]);
    expect(calls[0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs");
    const error = await api().listSendAs().catch(caught => caught);
    expect(error).toBeInstanceOf(GmailApiError);
    expect(String(error)).toContain("users.settings.sendAs.list");
  });
});

describe("chooseSender", () => {
  it("takes a requested Send mail as address case-insensitively, with its display name and Reply-To", () => {
    expect(chooseSender(SEND_AS, {requested: "TEAM@example.com", addressedTo: ["default@example.com"]}))
      .toEqual({
        from: "\"Team \\\"Ops\\\"\" <team@example.com>",
        replyTo: ["help@example.com"],
        mailboxAddresses: ["me@example.com", "team@example.com", "default@example.com"],
      });
    expect(chooseSender(SEND_AS, {requested: " me@example.com "}).from).toBe("me@example.com");
  });

  it("refuses an address Gmail does not offer, pointing to listSendAsAddresses() without listing them", () => {
    expect(() => chooseSender(SEND_AS, {requested: "other@example.com"})).toThrow(
      "other@example.com is not an address this Gmail mailbox can send mail as. Use one of the " +
      "addresses listSendAsAddresses() returns. Gmail adds");
    expect(() => chooseSender(SEND_AS, {requested: "other@example.com"})).not.toThrow(/team@example\.com/);
    for (const requested of ["not an address", "Anything <me@example.com>", "team@example.com sales@example.com"]) {
      expect(() => chooseSender(SEND_AS, {requested})).toThrow(/"from" must be a bare email address/);
    }
  });

  it("defaults to the first address the source reached, then Gmail's default, then the primary", () => {
    expect(chooseSender(SEND_AS, {addressedTo: ["someone@example.com", "Team@example.com", "me@example.com"]})
      .from).toBe("\"Team \\\"Ops\\\"\" <team@example.com>");
    expect(chooseSender(SEND_AS, {addressedTo: ["someone@example.com"]}).from).toBe("default@example.com");
    expect(chooseSender(SEND_AS.slice(0, 2)).from).toBe("me@example.com");
    expect(chooseSender(SEND_AS.slice(0, 2)).replyTo).toEqual([]);
  });

  it("infers the sender from the primary's Gmail variants only, and takes only an exact from", () => {
    expect(chooseSender(SEND_AS, {addressedTo: ["me+support@example.com"]}).from).toBe("me@example.com");
    // Another domain's plus-addressing is its own: the alias is not inferred from a tagged variant.
    expect(chooseSender(SEND_AS, {addressedTo: ["team+reports@example.com", "me@example.com"]}).from)
      .toBe("me@example.com");
    const gmail: GmailSendAs[] = [
      {address: "jane.doe@gmail.com", isPrimary: true, isDefault: false, treatAsAlias: true},
      {address: "support@partner.example", isPrimary: false, isDefault: true, treatAsAlias: true},
    ];
    expect(chooseSender(gmail, {addressedTo: ["JaneDoe+x@googlemail.com", "support@partner.example"]}).from)
      .toBe("jane.doe@gmail.com");
    expect(() => chooseSender(SEND_AS, {requested: "me+support@example.com"}))
      .toThrow(/not an address this Gmail mailbox can send mail as/);
  });

  it("infers a delegated identity only from mail this mailbox sent from it", () => {
    expect(chooseSender(SEND_AS, {addressedTo: ["boss@example.com", "me@example.com"]}).from)
      .toBe("me@example.com");
    expect(chooseSender(SEND_AS, {addressedTo: ["boss@example.com"]}).from).toBe("default@example.com");
    expect(chooseSender(SEND_AS, {sentFrom: "Boss@example.com", addressedTo: ["team@example.com"]}).from)
      .toBe("boss@example.com");
    // A Sent message's recipients are never where it was received: a retired From falls to the default.
    expect(chooseSender(SEND_AS, {sentFrom: "retired@example.com", addressedTo: ["team@example.com"]}).from)
      .toBe("default@example.com");
  });
});

describe("headerAddresses", () => {
  const headers = [
    {name: "From", value: "me@example.com"},
    {name: "Delivered-To", value: "delivered@example.com"},
    {name: "Cc", value: "Cc Person <cc@example.com>"},
    {name: "To", value: "a@example.com, b@example.com"},
    {name: "Delivered-To", value: "second@example.com"},
  ];

  it("lists To, then Cc, then each Delivered-To, or the headers named", () => {
    expect(headerAddresses(headers)).toEqual([
      "a@example.com", "b@example.com", "cc@example.com", "delivered@example.com", "second@example.com",
    ]);
    expect(headerAddresses(headers, ["from"])).toEqual(["me@example.com"]);
    expect(headerAddresses(undefined)).toEqual([]);
  });
});

describe("outbound builders", () => {
  const sender = chooseSender(SEND_AS, {requested: "team@example.com"});
  const source = buildEncodedEmail({
    from: "customer@example.com",
    to: ["team@example.com"],
    cc: ["me@example.com", "default@example.com", "boss@example.com", "other@example.com"],
    bcc: [],
    subject: "Help",
    text: "Source",
    messageId: "<source@example.com>",
    attachments: [],
  });
  const sourceMessage = {id: "m1", threadId: "t1", internalDate: "1", raw: source};

  it("write the given sender's From and Reply-To", async () => {
    const built = [
      api().buildSendRaw(sender, ["to@example.com"], "Subject", "Body"),
      await api().buildReplyRaw(sender, sourceMessage, "Reply", false),
      await api().buildForwardRaw(sender, sourceMessage, ["to@example.com"]),
    ];
    for (const message of built) {
      expect(message.from).toBe(sender.from);
      expect(message.replyTo).toEqual(["help@example.com"]);
      const parsed = await parseMimeMessage(message.raw);
      expect(parsed.from).toEqual({address: "team@example.com", name: "Team \"Ops\""});
      expect(parsed.replyTo).toEqual([{address: "help@example.com", name: ""}]);
    }
  });

  it("write an address holding replacement patterns as it is", async () => {
    const message = api().buildSendRaw(
      {from: "cash$&$$@example.com", replyTo: []}, ["to@example.com"], "Subject", "Body");
    expect((await parseMimeMessage(message.raw)).from?.address).toBe("cash$&$$@example.com");
  });

  it("reply to a group alias that names itself as Reply-To", async () => {
    const groupMail = buildEncodedEmail({
      from: "customer@example.com", replyTo: ["team@example.com"], to: ["team@example.com"],
      cc: ["other@example.com"], bcc: [], subject: "Help", text: "Source",
      messageId: "<group@example.com>", attachments: [],
    });
    const message = {id: "m2", threadId: "t2", internalDate: "1", raw: groupMail};
    const reply = await api().buildReplyRaw(sender, message, "Reply", false);
    expect({from: reply.from, to: reply.to}).toEqual({from: sender.from, to: ["team@example.com"]});
    const replyAll = await api().buildReplyRaw(sender, message, "Reply", true);
    expect({to: replyAll.to, cc: replyAll.cc}).toEqual({to: ["team@example.com"], cc: ["other@example.com"]});
  });

  it("reply to a group alias named in Reply-To even when it is also a Delivered-To hop", async () => {
    const groupMail = buildEncodedEmail({
      from: "customer@example.com", replyTo: ["team@example.com"], to: ["team@example.com"],
      cc: ["other@example.com"], bcc: [], subject: "Help", text: "Source",
      messageId: "<hop@example.com>", attachments: [],
    });
    const raw = btoa("Delivered-To: team@example.com\r\n" + atob(groupMail.replaceAll("-", "+").replaceAll("_", "/")))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const message = {id: "m7", threadId: "t7", internalDate: "1", raw};
    expect((await api().buildReplyRaw(sender, message, "Reply", false)).to).toEqual(["team@example.com"]);
  });

  it("keep a group alias that mail this mailbox sent was addressed to", async () => {
    const sentMail = buildEncodedEmail({
      from: "me@example.com", to: ["team@example.com", "customer@example.com"], cc: [], bcc: [],
      subject: "Update", text: "Source", messageId: "<sent@example.com>", attachments: [],
    });
    const message = {id: "m3", threadId: "t3", internalDate: "1", labelIds: ["SENT"], raw: sentMail};
    expect((await api().buildReplyRaw(sender, message, "Follow-up", false)).to).toEqual(["team@example.com"]);
    expect((await api().buildReplyRaw(sender, message, "Follow-up", true)).to)
      .toEqual(["team@example.com", "customer@example.com"]);
  });

  it("answer an imported Sent copy whose Delivered-To names an earlier hop as mail it sent", async () => {
    const imported = buildEncodedEmail({
      from: "me@example.com", replyTo: ["helpdesk@example.com"], to: ["customer@example.com"],
      cc: [], bcc: [], subject: "Imported", text: "Source", messageId: "<imported@example.com>",
      attachments: [],
    });
    const raw = btoa("Delivered-To: previous-hop@example.net\r\n" + atob(imported.replaceAll("-", "+").replaceAll("_", "/")))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const message = {id: "m5", threadId: "t5", internalDate: "1", labelIds: ["SENT"], raw};
    expect((await api().buildReplyRaw(sender, message, "Follow-up", false)).to).toEqual(["customer@example.com"]);
  });

  it("take delivery to a plus-address of the mailbox as delivery here", async () => {
    const teammateMail = buildEncodedEmail({
      from: "team@example.com", replyTo: ["teammate@example.com"], to: ["me+work@example.com"],
      cc: [], bcc: [], subject: "Handoff", text: "Source", messageId: "<plus@example.com>", attachments: [],
    });
    const raw = btoa("Delivered-To: me+work@example.com\r\n" + atob(teammateMail.replaceAll("-", "+").replaceAll("_", "/")))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const message = {id: "m6", threadId: "t6", internalDate: "1", labelIds: ["SENT"], raw};
    expect((await api().buildReplyRaw(sender, message, "Reply", false)).to).toEqual(["teammate@example.com"]);
  });

  it("answer a delivered copy still labelled SENT as received mail", async () => {
    const teammateMail = buildEncodedEmail({
      from: "team@example.com", replyTo: ["teammate@example.com"],
      to: ["me@example.com", "customer@example.com"], cc: ["default@example.com"], bcc: [],
      subject: "Handoff", text: "Source", messageId: "<handoff@example.com>", attachments: [],
    });
    const raw = btoa("Delivered-To: me@example.com\r\n" + atob(teammateMail.replaceAll("-", "+").replaceAll("_", "/")))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const message = {id: "m4", threadId: "t4", internalDate: "1", labelIds: ["SENT", "INBOX"], raw};
    const reply = await api().buildReplyRaw(sender, message, "Reply", true);
    expect({to: reply.to, cc: reply.cc}).toEqual({to: ["teammate@example.com"], cc: ["customer@example.com"]});
  });

  it("leave the mailbox's own addresses out of a calculated reply-all, not someone else's identity", async () => {
    const reply = await api().buildReplyRaw(sender, sourceMessage, "Reply", true);
    expect({to: reply.to, cc: reply.cc})
      .toEqual({to: ["customer@example.com"], cc: ["boss@example.com", "other@example.com"]});
  });
});
