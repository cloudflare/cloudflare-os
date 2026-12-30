import { describe, expect, it } from "vitest";
import { appMentionedAlone, mentionsAppOrUnverifiedBot, resolveAddressee, routeMention } from "../src/chat-addressing";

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

/** Lets an asker prompt all but `refused`. */
const no = (...refused: { connectionId: string }[]) => (candidate: { connectionId: string }) => !refused.includes(candidate);
/** A message's annotation mentioning `name`. */
const mention = (name: string, type = "BOT", as = "MENTION") =>
  ({ type: "USER_MENTION", userMention: { type: as, user: { name: `users/${name}`, type } } });

describe("routeMention", () => {
  const triage = { connectionId: "c-triage", slug: "triage", displayName: "Triage", listenAll: true as const };
  const audit = { connectionId: "c-audit", slug: "audit", displayName: "Audit", listenAll: true as const };

  it("routes among the gadgets answering @mentions alone unless a listener is named", () => {
    expect(routeMention("hello", [docs, triage])).toEqual({ kind: "to", target: docs, prompt: "hello", bySlug: false });
    expect(routeMention("hello", [docs, deploy, triage])).toEqual({ kind: "ambiguous" });
    expect(routeMention("Triage: hello", [docs, triage], docs.connectionId))
      .toEqual({ kind: "listeners", targets: [triage], prompt: "hello", named: true });
  });

  it("reaches every listener the asker may prompt where they may prompt no gadget answering @mentions, if there is any", () => {
    expect(routeMention("hello", [docs, triage], docs.connectionId, no(docs)))
      .toEqual({ kind: "listeners", targets: [triage], prompt: "hello", named: false });
    expect(routeMention("hello", [docs, triage], undefined, no(docs, triage))).toEqual({ kind: "denied", scope: "none" });
    expect(routeMention(" hello ", [triage, audit])).toEqual({ kind: "listeners", targets: [triage, audit], prompt: "hello", named: false });
    expect(routeMention("hello", [triage, audit], undefined, no(audit)))
      .toEqual({ kind: "listeners", targets: [triage], prompt: "hello", named: false });
    expect(routeMention("hello", [triage], undefined, no(triage))).toEqual({ kind: "denied", scope: "none" });
  });

  it("denies a slug naming a listener the asker may not prompt without falling through", () => {
    for (const candidates of [[docs, triage], [docs, deploy, triage], [audit, triage]]) {
      expect(routeMention("triage: hello", candidates, undefined, no(triage))).toEqual({ kind: "denied", scope: "gadget" });
    }
    expect(routeMention("triage: hello", [triage], undefined, no(triage))).toEqual({ kind: "denied", scope: "none" });
    // Unknown prefixes still pass through as ordinary text.
    expect(routeMention("FYI: hello", [docs, triage], undefined, no(triage)))
      .toEqual({ kind: "to", target: docs, prompt: "FYI: hello", bySlug: false });
  });

  it("answers help whatever listens", () => {
    for (const candidates of [[triage], [docs, triage]]) expect(routeMention("help", candidates)).toEqual({ kind: "help" });
  });
});

describe("a message's mentions of the Chat app", () => {
  it("tells the app from other apps once it is known, and takes any app for it until then", () => {
    const other = { annotations: [mention("other")] };
    expect(mentionsAppOrUnverifiedBot({ annotations: [mention("other"), mention("app")] }, "users/app")).toBe(true);
    expect(mentionsAppOrUnverifiedBot({ annotations: [mention("app", "BOT", "ADD")] }, "users/app")).toBe(true);
    expect(mentionsAppOrUnverifiedBot(other, "users/app")).toBe(false);
    expect(mentionsAppOrUnverifiedBot(other)).toBe(true);
    expect(mentionsAppOrUnverifiedBot({ annotations: [mention("bob", "HUMAN"), { type: "SLASH_COMMAND" }] })).toBe(false);
    expect(mentionsAppOrUnverifiedBot({})).toBe(false);
  });

  it("learns which user the app is only from the one app a message mentions", () => {
    expect(appMentionedAlone({ annotations: [mention("bob", "HUMAN"), mention("app")] })).toBe("users/app");
    expect(appMentionedAlone({ annotations: [mention("other"), mention("app")] })).toBeUndefined();
    expect(appMentionedAlone({ annotations: [mention("app", "BOT", "ADD"), mention("other")] })).toBeUndefined();
    expect(appMentionedAlone({ annotations: [mention("other", "BOT", "ADD")] })).toBeUndefined();
    expect(appMentionedAlone({})).toBeUndefined();
  });
});

describe("resolveAddressee for an asker allowed only some gadgets", () => {
  const secret = { connectionId: "c-secret", slug: "secret", displayName: "Secret" };
  const open = (candidate: { connectionId: string }) => candidate.connectionId !== secret.connectionId;

  it("denies an asker allowed none anything but help", () => {
    expect(resolveAddressee("hi", [secret], undefined, open)).toEqual({ kind: "denied", scope: "none" });
    expect(resolveAddressee("help", [secret], undefined, open)).toEqual({ kind: "help" });
  });

  it("reads a slug naming a gadget the asker may not prompt as it would any unknown word", () => {
    for (const word of ["secret", "FYI"]) {
      expect(resolveAddressee(`${word}: hi`, [docs, secret], undefined, open))
        .toEqual({ kind: "to", target: docs, prompt: `${word}: hi`, bySlug: false });
      expect(resolveAddressee(`${word}: hi`, [docs, deploy, secret], undefined, open)).toEqual({ kind: "ambiguous" });
      expect(resolveAddressee(`${word}: hi`, [docs, deploy, secret], deploy.connectionId, open))
        .toEqual({ kind: "to", target: deploy, prompt: `${word}: hi`, bySlug: false });
      expect(resolveAddressee(`${word}: hi`, [docs, secret], secret.connectionId, open))
        .toEqual({ kind: "denied", scope: "gadget" });
    }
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
