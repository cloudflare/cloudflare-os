import { describe, expect, it, vi } from "vitest";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/client";

import { FetchNotStartedError } from "../src/fetch.js";
import {
  isCredentialRejection,
  OAuthAttemptError,
  oauthFetch,
  revokeToken,
  safeOAuthError,
} from "../src/oauth.js";
import { safeServerText } from "../src/util.js";

describe("isCredentialRejection", () => {
  it.each([
    OAuthErrorCode.InvalidGrant,
    OAuthErrorCode.InvalidClient,
    OAuthErrorCode.UnauthorizedClient,
    OAuthErrorCode.InvalidScope,
  ])("treats the authorization server's %s verdict as final", code => {
    expect(isCredentialRejection(new OAuthError(code, "credential rejected"))).toBe(true);
  });

  it("keeps outages and unknown failures transient", () => {
    expect(isCredentialRejection(
      new OAuthError(OAuthErrorCode.TemporarilyUnavailable, "try later"))).toBe(false);
    expect(isCredentialRejection(new Error("network error"))).toBe(false);
  });
});

describe("safeServerText", () => {
  it("flattens and caps server-written text", () => {
    expect(safeServerText("denied\nERROR fake entry")).toBe("denied ERROR fake entry");
    expect(safeServerText("x".repeat(10_000))!.length).toBeLessThan(250);
  });
});

describe("oauthFetch", () => {
  it.each([
    [400, JSON.stringify({ error: "invalid_grant", error_description: "private" }), "invalid_grant"],
    [200, JSON.stringify({ error: "invalid_client", reason: "private" }), "invalid_client"],
    [400, JSON.stringify({ error: "private" }), "server_error"],
    [503, "private", "server_error"],
  ] as const)("filters OAuth diagnostics at HTTP %s", async (status, body, code) => {
    vi.stubGlobal("fetch", async () => new Response(body, { status, statusText: "private" }));
    try {
      const response = await oauthFetch({})("https://auth.example.com/token");
      expect(response.status).toBe(status);
      expect(response.statusText).not.toContain("private");
      expect(await response.json()).toEqual({
        error: code, error_description: "The authorization server rejected the request.",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    JSON.stringify({ access_token: "at", token_type: "Bearer", error: null }),
    JSON.stringify({ access_token: "at", token_type: "Bearer", error: "" }),
    JSON.stringify({ issuer: "https://auth.example.com" }),
  ])("passes a successful response through unchanged: %s", async body => {
    vi.stubGlobal("fetch", async () => new Response(body, {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    try {
      const response = await oauthFetch({})("https://auth.example.com/token");
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");
      expect(await response.text()).toBe(body);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("safeOAuthError", () => {
  it("keeps only allowlisted refusal codes, without a provider message or cause", () => {
    const err = safeOAuthError(new OAuthError(OAuthErrorCode.InvalidGrant, "private failure text"));
    expect(err.message).toBe("The authorization server rejected the request (invalid_grant).");
    expect(err.cause).toBeUndefined();
  });

  it.each([
    new Error("malformed OAuth response with Basic credentials and new private values"),
    new OAuthError(OAuthErrorCode.ServerError, "private provider message"),
    new Error("private details", { cause: new Error("private nested details") }),
    // An SDK diagnostic is replaced only on an exact match, never on a prefix.
    new Error("Incompatible auth server: does not support dynamic client registration private"),
    new Error("HTTP 500 trying to load OAuth metadata from https://private.example/meta"),
  ])("drops SDK and upstream text completely", error => {
    const err = safeOAuthError(error);
    expect(err.message).toBe("The authorization server request failed.");
    expect(err.cause).toBeUndefined();
    expect(err.stack).not.toContain("private");
  });

  it("names any other error code the SDK defines, without the provider's text", () => {
    const err = safeOAuthError(
      new OAuthError(OAuthErrorCode.TemporarilyUnavailable, "private provider message"));
    expect(err.message).toBe(
      "The authorization server returned an error (temporarily_unavailable).");
    expect(err.cause).toBeUndefined();
  });

  it.each([
    new OAuthAttemptError("This authorization attempt was replaced by a newer connection."),
    new FetchNotStartedError("Refusing to contact 10.0.0.5."),
  ])("keeps a failure this package raised itself: $message", error => {
    const err = safeOAuthError(error);
    expect(err).not.toBe(error);
    expect(err.message).toBe(error.message);
    expect(err.cause).toBeUndefined();
  });

  it.each([
    ["Incompatible auth server: does not support dynamic client registration",
      "The authorization server does not support dynamic client registration."],
    ["HTTP 404 trying to load well-known OAuth metadata",
      "The authorization server's metadata request failed with HTTP 404."],
  ])("explains an incompatibility the SDK reports in fixed words: %s", (reported, shown) => {
    expect(safeOAuthError(new Error(reported)).message).toBe(shown);
  });
});

describe("revokeToken", () => {
  it("uses public-client authentication and reports rejection", async () => {
    let request: RequestInit | undefined;
    const discovery = {
      authorizationServerMetadata: { revocation_endpoint: "https://auth.example/revoke" },
    } as never;
    const client = { client_id: "client-id", client_secret: "must-not-send" } as never;

    await revokeToken(discovery, client, "refresh-token", "refresh_token", async (_url, init) => {
      request = init;
      return new Response(null, { status: 200 });
    });

    expect(new Headers(request?.headers).has("Authorization")).toBe(false);
    expect(String(request?.body)).toBe(
      "token=refresh-token&token_type_hint=refresh_token&client_id=client-id");
    await expect(revokeToken(discovery, client, "refresh-token", "refresh_token",
      async () => new Response(null, { status: 400 }))).rejects.toThrow(/HTTP 400/);
  });
});
