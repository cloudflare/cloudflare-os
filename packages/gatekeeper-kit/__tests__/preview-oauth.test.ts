import { decodeJwt, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
  handlePreviewOAuthCallback,
  PreviewOAuth,
  PreviewOAuthConfigurationError,
  type PreviewOAuthEnv,
  type PreviewOAuthState,
} from "../src/preview-oauth";

const STATE_SECRET = "test-state-secret";
const STATE_KEY = new TextEncoder().encode(STATE_SECRET);
const STABLE_CALLBACK = "https://gatekeeper.example.workers.dev/oauth";
const PREVIEW_CALLBACK = "https://preview-gatekeeper.example.workers.dev/oauth";
const DOT_PREVIEW_CALLBACK = "https://preview.gatekeeper.example.workers.dev/oauth";
const STATE: PreviewOAuthState = {
  userObjectId: "0".repeat(64),
  oauthNonce: "1".repeat(64),
};
const STABLE_ENV: PreviewOAuthEnv = {
  OAUTH_ALLOW_PREVIEW_REDIRECTS: "true",
  OAUTH_STATE_SIGNING_SECRET: STATE_SECRET,
};
const PREVIEW_ENV: PreviewOAuthEnv = {
  ...STABLE_ENV,
  OAUTH_REDIRECT_URI: STABLE_CALLBACK,
};

async function signedState(returnUrl: string, extra: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ ...STATE, returnUrl, ...extra })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(STATE_KEY);
}

describe("PreviewOAuth", () => {
  it("keeps direct callbacks on the legacy state wire format", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: {} });
    const encoded = await oauth.createAuthorizationState(STATE);

    expect(oauth.redirectUri).toBe(STABLE_CALLBACK);
    expect(encoded).toBe(`${STATE.userObjectId}:${STATE.oauthNonce}`);
    await expect(oauth.handleCallback(new URL(`${STABLE_CALLBACK}?state=${encoded}`)))
      .resolves.toEqual({ kind: "local", state: STATE });
  });

  it("creates Google's compatible short-lived HS256 state for a preview", async () => {
    const oauth = new PreviewOAuth({ callbackUri: PREVIEW_CALLBACK, env: PREVIEW_ENV });
    const encoded = await oauth.createAuthorizationState(STATE);
    const payload = decodeJwt(encoded);

    expect(oauth.redirectUri).toBe(STABLE_CALLBACK);
    expect(encoded.split(".")).toHaveLength(3);
    expect(payload).toMatchObject({ ...STATE, returnUrl: PREVIEW_CALLBACK });
    expect(typeof payload.iat).toBe("number");
    expect(typeof payload.exp).toBe("number");
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(10 * 60);

    await expect(oauth.handleCallback(
      new URL(`${PREVIEW_CALLBACK}?code=code&state=${encodeURIComponent(encoded)}`),
    )).resolves.toEqual({ kind: "local", state: STATE });
  });

  it("requires the exact enable value and a signing secret for dynamic callbacks", () => {
    for (const value of [undefined, false, "false", "TRUE"]) {
      expect(() => new PreviewOAuth({
        callbackUri: PREVIEW_CALLBACK,
        env: { ...PREVIEW_ENV, OAUTH_ALLOW_PREVIEW_REDIRECTS: value },
      })).toThrow(PreviewOAuthConfigurationError);
    }

    expect(() => new PreviewOAuth({
      callbackUri: PREVIEW_CALLBACK,
      env: { ...PREVIEW_ENV, OAUTH_ALLOW_PREVIEW_REDIRECTS: true },
    })).not.toThrow();
    expect(() => new PreviewOAuth({
      callbackUri: PREVIEW_CALLBACK,
      env: { ...PREVIEW_ENV, OAUTH_STATE_SIGNING_SECRET: undefined },
    })).toThrow(/signing secret/i);
  });

  it("returns OAUTH_REDIRECT_URI byte-for-byte", () => {
    const redirectUri = "https://gatekeeper.example.workers.dev:443/oauth";
    const oauth = new PreviewOAuth({
      callbackUri: PREVIEW_CALLBACK,
      env: { ...PREVIEW_ENV, OAUTH_REDIRECT_URI: redirectUri },
    });

    expect(oauth.redirectUri).toBe(redirectUri);
  });

  it("rejects unsafe or unrelated callback configuration before authorization", () => {
    for (const callbackUri of [
      "http://preview-gatekeeper.example.workers.dev/oauth",
      "https://user:pass@preview-gatekeeper.example.workers.dev/oauth",
      `${PREVIEW_CALLBACK}?next=bad`,
      `${PREVIEW_CALLBACK}#fragment`,
      "https://unrelated.example.workers.dev/oauth",
      "https://preview-gatekeeper.example.workers.dev/not-oauth",
    ]) {
      expect(() => new PreviewOAuth({ callbackUri, env: PREVIEW_ENV }))
        .toThrow(PreviewOAuthConfigurationError);
    }
    expect(() => new PreviewOAuth({
      callbackUri: PREVIEW_CALLBACK,
      env: { ...PREVIEW_ENV, OAUTH_REDIRECT_URI: "http://gatekeeper.example.workers.dev/oauth" },
    })).toThrow(PreviewOAuthConfigurationError);
  });

  it("rejects tampered, expired, malformed, and non-HS256 state", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV });
    const valid = await signedState(PREVIEW_CALLBACK);
    const segments = valid.split(".");
    if (!segments[1]) throw new Error("Expected a three-segment JWT");
    segments[1] = `${segments[1].startsWith("A") ? "B" : "A"}${segments[1].slice(1)}`;
    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(segments.join("."))}`),
    )).rejects.toThrow();

    const now = Math.floor(Date.now() / 1000);
    const expired = await new SignJWT({ ...STATE, returnUrl: PREVIEW_CALLBACK })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(now - 120)
      .setExpirationTime(now - 60)
      .sign(STATE_KEY);
    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(expired)}`),
    )).rejects.toThrow();

    const wrongAlgorithm = await new SignJWT({ ...STATE, returnUrl: PREVIEW_CALLBACK })
      .setProtectedHeader({ alg: "HS384", typ: "JWT" })
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(STATE_KEY);
    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(wrongAlgorithm)}`),
    )).rejects.toThrow();
    await expect(oauth.handleCallback(new URL(`${STABLE_CALLBACK}?state=not-valid-state`)))
      .rejects.toThrow(/invalid/i);
  });

  it("requires exact signed claims and well-formed local identifiers", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV });
    const unexpected = await signedState(PREVIEW_CALLBACK, { unexpected: true });
    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(unexpected)}`),
    )).rejects.toThrow(/invalid/i);

    const missingTimes = await new SignJWT({ ...STATE, returnUrl: PREVIEW_CALLBACK })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(STATE_KEY);
    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(missingTimes)}`),
    )).rejects.toThrow();

    await expect(new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: {} })
      .createAuthorizationState({ ...STATE, userObjectId: "not-an-id" }))
      .rejects.toThrow(/invalid/i);
    await expect(oauth.handleCallback(new URL(STABLE_CALLBACK))).rejects.toThrow(/state/i);
  });

  it("accepts only the stable callback and its Worker Preview hosts", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV });
    for (const returnUrl of [STABLE_CALLBACK, PREVIEW_CALLBACK, DOT_PREVIEW_CALLBACK]) {
      const encoded = await signedState(returnUrl);
      await expect(oauth.handleCallback(
        new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(encoded)}`),
      )).resolves.toMatchObject(returnUrl === STABLE_CALLBACK
        ? { kind: "local", state: STATE }
        : { kind: "relay" });
    }

    for (const returnUrl of [
      "https://attacker.example/oauth",
      "https://gatekeeper.example.workers.dev.attacker.example/oauth",
      "https://preview-gatekeeper.example.workers.dev/not-oauth",
      `${PREVIEW_CALLBACK}?next=bad`,
      `${PREVIEW_CALLBACK}#fragment`,
      "https://user:pass@preview-gatekeeper.example.workers.dev/oauth",
      "http://preview-gatekeeper.example.workers.dev/oauth",
      "https://preview-gatekeeper.example.workers.dev:8443/oauth",
    ]) {
      const encoded = await signedState(returnUrl);
      await expect(oauth.handleCallback(
        new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(encoded)}`),
      )).rejects.toThrow(/return URL/i);
    }
  });

  it("does not accept a signed return URL when preview redirects are disabled", async () => {
    const oauth = new PreviewOAuth({
      callbackUri: STABLE_CALLBACK,
      env: { OAUTH_STATE_SIGNING_SECRET: STATE_SECRET },
    });
    const encoded = await signedState(PREVIEW_CALLBACK);

    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(encoded)}`),
    )).rejects.toThrow(/not allowed/i);
  });

  it("requires the shared secret when a stable Worker receives signed state", async () => {
    const oauth = new PreviewOAuth({
      callbackUri: STABLE_CALLBACK,
      env: { OAUTH_ALLOW_PREVIEW_REDIRECTS: "true" },
    });
    const encoded = await signedState(PREVIEW_CALLBACK);

    await expect(oauth.handleCallback(
      new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(encoded)}`),
    )).rejects.toBeInstanceOf(PreviewOAuthConfigurationError);
  });

  it("relays the standard provider result set and unchanged signed state", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV });
    const encoded = await signedState(PREVIEW_CALLBACK);
    const callback = new URL(STABLE_CALLBACK);
    callback.searchParams.set("error", "access_denied");
    callback.searchParams.set("error_description", "The user denied the request");
    callback.searchParams.set("error_uri", "https://provider.example/errors/access_denied");
    callback.searchParams.set("iss", "https://provider.example");
    callback.searchParams.set("scope", "private-scope");
    callback.searchParams.set("state", encoded);
    const result = await oauth.handleCallback(callback);
    if (result.kind !== "relay") throw new Error("Expected a relay response");
    const location = new URL(result.response.headers.get("location") ?? "");

    expect(result.response.status).toBe(302);
    expect(location.origin + location.pathname).toBe(PREVIEW_CALLBACK);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe(encoded);
    // The error triple is what the preview's own failure page has to work from, and `iss` is
    // RFC 9207 mix-up defense: dropping it would disarm the check on the leg that runs it.
    expect(location.searchParams.get("error_description")).toBe("The user denied the request");
    expect(location.searchParams.get("error_uri"))
      .toBe("https://provider.example/errors/access_denied");
    expect(location.searchParams.get("iss")).toBe("https://provider.example");
    // Anything the provider adds that this deployment did not name stays behind.
    expect(location.searchParams.has("scope")).toBe(false);
  });

  it("forwards a deployment-configured extra parameter, and nothing beside it", async () => {
    const oauth = new PreviewOAuth({
      callbackUri: STABLE_CALLBACK,
      env: STABLE_ENV,
      relayParams: ["authuser"],
    });
    const encoded = await signedState(PREVIEW_CALLBACK);
    const callback = new URL(STABLE_CALLBACK);
    callback.searchParams.set("code", "authorization-code");
    callback.searchParams.set("authuser", "2");
    callback.searchParams.set("prompt", "consent");
    callback.searchParams.set("state", encoded);
    const result = await oauth.handleCallback(callback);
    if (result.kind !== "relay") throw new Error("Expected a relay response");
    const location = new URL(result.response.headers.get("location") ?? "");

    expect(location.searchParams.get("authuser")).toBe("2");
    expect(location.searchParams.has("prompt")).toBe(false);
  });

  it("refuses relay parameters the kit owns, already forwards, or repeats", () => {
    // A repeat would append each provider occurrence once per listing, manufacturing duplicates
    // the provider never sent.
    for (const relayParams of [["state"], ["code"], ["iss"], ["authuser", "authuser"]]) {
      expect(() => new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV, relayParams }))
        .toThrow(PreviewOAuthConfigurationError);
    }
  });

  it("relays every occurrence of a forwarded parameter, empty values included", async () => {
    // The preview's own RFC 9207 check decides whether an issuer is acceptable; collapsing a
    // duplicate or dropping an empty one would hide the ambiguity from the code that enforces it.
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV });
    const encoded = await signedState(PREVIEW_CALLBACK);
    const callback = new URL(STABLE_CALLBACK);
    callback.searchParams.append("iss", "https://provider.example");
    callback.searchParams.append("iss", "https://attacker.example");
    callback.searchParams.append("error_description", "");
    callback.searchParams.set("state", encoded);
    const result = await oauth.handleCallback(callback);
    if (result.kind !== "relay") throw new Error("Expected a relay response");
    const location = new URL(result.response.headers.get("location") ?? "");

    expect(location.searchParams.getAll("iss"))
      .toEqual(["https://provider.example", "https://attacker.example"]);
    expect(location.searchParams.getAll("error_description")).toEqual([""]);
    // Still exactly one state, and it is the kit's.
    expect(location.searchParams.getAll("state")).toEqual([encoded]);
  });

  it("relays successful callbacks behind a shared router path", async () => {
    const stableCallback = "https://router.example.workers.dev/gatekeeper/google/oauth";
    const previewCallback = "https://preview-router.example.workers.dev/gatekeeper/google/oauth";
    const preview = new PreviewOAuth({
      callbackUri: previewCallback,
      env: { ...PREVIEW_ENV, OAUTH_REDIRECT_URI: stableCallback },
    });
    const encoded = await preview.createAuthorizationState(STATE);
    const stable = new PreviewOAuth({ callbackUri: stableCallback, env: STABLE_ENV });
    const result = await stable.handleCallback(
      new URL(`${stableCallback}?code=authorization-code&state=${encodeURIComponent(encoded)}`),
    );
    if (result.kind !== "relay") throw new Error("Expected a relay response");
    const location = new URL(result.response.headers.get("location") ?? "");

    expect(location.origin + location.pathname).toBe(previewCallback);
    expect(location.searchParams.get("code")).toBe("authorization-code");
    expect(location.searchParams.get("state")).toBe(encoded);
  });
});

describe("handlePreviewOAuthCallback", () => {
  function makeAccount(overrides: {
    consumeOAuthNonce?: (oauthNonce: string) => Promise<boolean>;
    acceptAuthCode?: (code: string, oauthNonce: string) => Promise<string | null>;
  } = {}) {
    return {
      consumeOAuthNonce: vi.fn(async (_oauthNonce: string) => true),
      acceptAuthCode: vi.fn(async (_code: string, _oauthNonce: string): Promise<string | null> => "ok"),
      ...overrides,
    };
  }

  it("relays preview callbacks without resolving a local account", async () => {
    const preview = new PreviewOAuth({ callbackUri: PREVIEW_CALLBACK, env: PREVIEW_ENV });
    const encoded = await preview.createAuthorizationState(STATE);
    const stable = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: STABLE_ENV });
    const accountFor = vi.fn<() => ReturnType<typeof makeAccount> | null>();

    const response = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?code=abc&state=${encodeURIComponent(encoded)}`),
      previewOAuth: stable,
      accountFor,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain(PREVIEW_CALLBACK);
    expect(accountFor).not.toHaveBeenCalled();
  });

  it("returns 400 on malformed state or unknown account, and 500 on missing signing secret", async () => {
    const direct = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: {} });
    const account = makeAccount();
    const malformed = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=not-valid&code=abc`),
      previewOAuth: direct,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).toBe("Error: malformed state");

    const encoded = await direct.createAuthorizationState(STATE);
    const unknownAccount = await handlePreviewOAuthCallback<ReturnType<typeof makeAccount>>({
      url: new URL(`${STABLE_CALLBACK}?state=${encoded}&code=abc`),
      previewOAuth: direct,
      accountFor: () => null,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });
    expect(unknownAccount.status).toBe(400);

    const signed = await signedState(PREVIEW_CALLBACK);
    const unconfigured = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=${encodeURIComponent(signed)}&code=abc`),
      previewOAuth: direct,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });
    expect(unconfigured.status).toBe(500);
  });

  it("consumes the OAuth nonce on provider refusal and renders invalidLinkHtml on replay", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: {} });
    const encoded = await oauth.createAuthorizationState(STATE);
    const account = makeAccount({
      consumeOAuthNonce: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    });
    const onProviderError = vi.fn((err: string) => new Response(`denied:${err}`, { status: 400 }));
    const url = new URL(`${STABLE_CALLBACK}?state=${encoded}&error=access_denied`);

    const first = await handlePreviewOAuthCallback({
      url,
      previewOAuth: oauth,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError,
      renderResult: value => new Response(value),
    });
    expect(first.status).toBe(400);
    expect(await first.text()).toBe("denied:access_denied");
    expect(account.consumeOAuthNonce).toHaveBeenCalledWith(STATE.oauthNonce);
    expect(account.acceptAuthCode).not.toHaveBeenCalled();

    const replay = await handlePreviewOAuthCallback({
      url,
      previewOAuth: oauth,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError,
      renderResult: value => new Response(value),
    });
    expect(replay.status).toBe(200);
    expect(await replay.text()).toBe("<p>invalid</p>");
    expect(replay.headers.get("cache-control")).toBe("no-store");
    expect(onProviderError).toHaveBeenCalledTimes(1);
  });

  it("requires code, renders invalidLinkHtml on null acceptAuthCode, and renders results", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: {} });
    const encoded = await oauth.createAuthorizationState(STATE);
    const account = makeAccount({
      acceptAuthCode: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("handoff-ok"),
    });

    const missingCode = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=${encoded}`),
      previewOAuth: oauth,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });
    expect(missingCode.status).toBe(400);
    expect(await missingCode.text()).toBe("Error: no 'code' provided");

    const stale = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=${encoded}&code=c1`),
      previewOAuth: oauth,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe("<p>invalid</p>");

    const ok = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=${encoded}&code=c2`),
      previewOAuth: oauth,
      accountFor: () => account,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(`rendered:${value}`),
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("rendered:handoff-ok");
    expect(account.acceptAuthCode).toHaveBeenLastCalledWith("c2", STATE.oauthNonce);
  });

  it("treats empty error= as absent and rejects empty code= without touching the account", async () => {
    const oauth = new PreviewOAuth({ callbackUri: STABLE_CALLBACK, env: {} });
    const encoded = await oauth.createAuthorizationState(STATE);

    const emptyErrorAccount = makeAccount();
    const withEmptyError = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=${encoded}&error=&code=c3`),
      previewOAuth: oauth,
      accountFor: () => emptyErrorAccount,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(`rendered:${value}`),
    });
    expect(withEmptyError.status).toBe(200);
    expect(await withEmptyError.text()).toBe("rendered:ok");
    expect(emptyErrorAccount.consumeOAuthNonce).not.toHaveBeenCalled();
    expect(emptyErrorAccount.acceptAuthCode).toHaveBeenCalledWith("c3", STATE.oauthNonce);

    const emptyCodeAccount = makeAccount();
    const withEmptyCode = await handlePreviewOAuthCallback({
      url: new URL(`${STABLE_CALLBACK}?state=${encoded}&code=`),
      previewOAuth: oauth,
      accountFor: () => emptyCodeAccount,
      invalidLinkHtml: "<p>invalid</p>",
      onProviderError: () => new Response("refused", { status: 400 }),
      renderResult: value => new Response(value),
    });
    expect(withEmptyCode.status).toBe(400);
    expect(await withEmptyCode.text()).toBe("Error: no 'code' provided");
    expect(emptyCodeAccount.consumeOAuthNonce).not.toHaveBeenCalled();
    expect(emptyCodeAccount.acceptAuthCode).not.toHaveBeenCalled();
  });
});
