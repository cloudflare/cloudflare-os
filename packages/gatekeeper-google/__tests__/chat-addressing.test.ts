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

  it("is ambiguous when the thread's routed gadget is gone, unless one is named", () => {
    expect(resolveAddressee("yes, go ahead", [docs], "deploy-conn")).toEqual({ kind: "ambiguous" });
    expect(resolveAddressee("docs: yes", [docs], "deploy-conn")).toEqual(
      { kind: "to", target: docs, prompt: "yes", bySlug: true });
  });

  it("treats a first word that is no gadget's slug as ordinary text", () => {
    expect(resolveAddressee("Error: build failed", [docs])).toEqual(
      { kind: "to", target: docs, prompt: "Error: build failed", bySlug: false });
  });

  it("needs whitespace or the end after the colon, so a URL is not an address", () => {
    const https = { connectionId: "c-https", slug: "https", displayName: "HTTPS" };
    expect(resolveAddressee("https://example.com is the reference", [https, docs], docs.connectionId)).toEqual(
      { kind: "to", target: docs, prompt: "https://example.com is the reference", bySlug: false });
    expect(resolveAddressee("https: is it up?", [https, docs], docs.connectionId)).toEqual(
      { kind: "to", target: https, prompt: "is it up?", bySlug: true });
    expect(resolveAddressee("https:", [https, docs])).toEqual({ kind: "to", target: https, prompt: "", bySlug: true });
    expect(resolveAddressee("docs:\nhi", [https, docs])).toEqual({ kind: "to", target: docs, prompt: "hi", bySlug: true });
  });

  it("recognizes help", () => {
    expect(resolveAddressee(" Help ", [docs])).toEqual({ kind: "help" });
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
