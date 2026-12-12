import { describe, expect, it } from "vitest";
import { addresseeList, botSignature, resolveAddressee } from "../src/chat-addressing";

const docs = { connectionId: "c-docs", slug: "docs", displayName: "Docs" };
const deploy = { connectionId: "c-deploy", slug: "deploy-status", displayName: "Deploy Status" };

describe("resolveAddressee", () => {
  it("requires the colon to address by slug", () => {
    expect(resolveAddressee("docs are broken", [docs])).toEqual(
      { kind: "to", target: docs, prompt: "docs are broken", bySlug: false });
  });

  it("addresses by slug ignoring case, dropping the prefix from the prompt", () => {
    expect(resolveAddressee("  Docs: hi ", [deploy, docs])).toEqual(
      { kind: "to", target: docs, prompt: "hi", bySlug: true });
  });

  it("lets a slug win over a thread routed to another gadget", () => {
    expect(resolveAddressee("deploy-status: is it green?", [docs, deploy], docs.connectionId)).toEqual(
      { kind: "to", target: deploy, prompt: "is it green?", bySlug: true });
  });

  it("sends bare text along the thread's route", () => {
    expect(resolveAddressee("and now?", [docs, deploy], deploy.connectionId)).toEqual(
      { kind: "to", target: deploy, prompt: "and now?", bySlug: false });
  });

  it("sends bare text to the only gadget", () => {
    expect(resolveAddressee("hello", [docs])).toEqual(
      { kind: "to", target: docs, prompt: "hello", bySlug: false });
  });

  it("is ambiguous with several gadgets and no route, or with none", () => {
    expect(resolveAddressee("hello", [docs, deploy])).toEqual({ kind: "ambiguous" });
    expect(resolveAddressee("other: hello", [docs, deploy], "c-gone")).toEqual({ kind: "ambiguous" });
    expect(resolveAddressee("hello", [])).toEqual({ kind: "ambiguous" });
  });

  it("recognizes help", () => {
    expect(resolveAddressee(" Help ", [docs])).toEqual({ kind: "help" });
  });
});

describe("resolveAddressee for an asker allowed only some gadgets", () => {
  const secret = { connectionId: "c-secret", slug: "secret", displayName: "Secret" };
  const open = (candidate: { connectionId: string }) => candidate.connectionId !== secret.connectionId;

  it("denies an asker allowed none, even for help", () => {
    expect(resolveAddressee("hi", [secret], undefined, open)).toEqual({ kind: "denied", scope: "none" });
    expect(resolveAddressee("help", [secret], undefined, open)).toEqual({ kind: "denied", scope: "none" });
  });

  it("denies a slug naming a gadget the asker may not prompt, rather than asking another", () => {
    expect(resolveAddressee("secret: hi", [docs, secret], undefined, open)).toEqual({ kind: "denied", scope: "gadget" });
  });

  it("denies a follow-up in a thread routed to a gadget the asker may not prompt", () => {
    expect(resolveAddressee("and then?", [docs, secret], secret.connectionId, open))
      .toEqual({ kind: "denied", scope: "gadget" });
  });

  it("lets a slug the asker may prompt win in a thread routed to one they may not", () => {
    expect(resolveAddressee("docs: hi", [docs, secret], secret.connectionId, open))
      .toEqual({ kind: "to", target: docs, prompt: "hi", bySlug: true });
  });

  it("counts only the gadgets the asker may prompt towards the only one", () => {
    expect(resolveAddressee("other: hi", [docs, secret], undefined, open))
      .toEqual({ kind: "to", target: docs, prompt: "other: hi", bySlug: false });
    expect(resolveAddressee("hi", [docs, deploy, secret], undefined, open)).toEqual({ kind: "ambiguous" });
  });

  it("answers help to an asker allowed any", () => {
    expect(resolveAddressee("help", [docs, secret], undefined, open)).toEqual({ kind: "help" });
  });
});

describe("addresseeList", () => {
  it("lists each gadget's slug and name between header and footer", () => {
    expect(addresseeList("Which gadget is this for?", [docs, deploy], "Start with one of these."))
      .toBe("Which gadget is this for?\n• `docs:` Docs\n• `deploy-status:` Deploy Status\nStart with one of these.");
  });
});

describe("botSignature", () => {
  it("names the gadget, and its owner when known", () => {
    expect(botSignature("Ping Bot", "Ada")).toBe("*Ping Bot* · Ada's gadget");
    expect(botSignature("Ping Bot")).toBe("*Ping Bot*");
  });
});
