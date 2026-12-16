import { describe, expect, it } from "vitest";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/client";

import { isCredentialRejection, revokeToken, safeOAuthError } from "../src/oauth.js";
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

describe("safeOAuthError", () => {
  it("keeps only allowlisted refusal codes, without a provider message or cause", () => {
    const err = safeOAuthError(new OAuthError(OAuthErrorCode.InvalidGrant, "private failure text"));
    expect(err.message).toBe("The authorization server rejected the request (invalid_grant).");
    expect(err.cause).toBeUndefined();
  });

  it.each([
    new Error("malformed OAuth response with Basic credentials and new private values"),
    new OAuthError(OAuthErrorCode.TemporarilyUnavailable, "private provider message"),
    new Error("private details", { cause: new Error("private nested details") }),
  ])("drops SDK and upstream text completely", error => {
    const err = safeOAuthError(error);
    expect(err.message).toBe("The authorization server request failed.");
    expect(err.cause).toBeUndefined();
    expect(err.stack).not.toContain("private");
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
