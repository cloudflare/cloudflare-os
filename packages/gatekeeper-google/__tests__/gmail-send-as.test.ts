import {afterEach, describe, expect, it, vi} from "vitest";
import { buildEncodedEmail, parseMimeMessage, usableGmailSendAs } from "../src/gmail-mime";
import {GmailApi, GmailApiError} from "../src/google-api";
import {chooseSender, type GmailSendAs} from "../src/gmail-send-as";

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
    expect(chooseSender(SEND_AS, {requested: "TEAM@example.com"})).toEqual({
      from: "\"Team \\\"Ops\\\"\" <team@example.com>",
      replyTo: ["help@example.com"],
      delegated: false,
    });
    expect(chooseSender(SEND_AS, {requested: " me@example.com "}).from).toBe("me@example.com");
  });

  it("marks an address with Treat as an alias off as delegated", () => {
    expect(chooseSender(SEND_AS, {requested: "boss@example.com"}))
      .toEqual({from: "boss@example.com", replyTo: [], delegated: true});
  });

  it("refuses an address Gmail does not offer, pointing to listSendAsAddresses() without listing them", () => {
    expect(() => chooseSender(SEND_AS, {requested: "other@example.com"})).toThrow(
      "The requested from is not an address this Gmail mailbox can send mail as. Use one of the " +
      "addresses listSendAsAddresses() returns. Gmail adds");
    expect(() => chooseSender(SEND_AS, {requested: "other@example.com"})).not.toThrow(/@example\.com/);
    expect(() => chooseSender(SEND_AS, {requested: "me+support@example.com"}))
      .toThrow(/not an address this Gmail mailbox can send mail as/);
    for (const requested of ["not an address", "Anything <me@example.com>", "team@example.com sales@example.com"]) {
      expect(() => chooseSender(SEND_AS, {requested})).toThrow(/"from" must be a bare email address/);
    }
  });

  it("defaults to Gmail's default address, then the primary", () => {
    expect(chooseSender(SEND_AS).from).toBe("default@example.com");
    expect(chooseSender(SEND_AS.slice(0, 2))).toEqual({from: "me@example.com", replyTo: [], delegated: false});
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
});
