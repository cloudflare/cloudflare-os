import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Jose from "jose";
import { accessRateLimitKey, verifyCfAccessJwt } from "../src/access.js";

const joseMocks = vi.hoisted(() => ({
  createRemoteJWKSet: vi.fn((_url: URL): unknown => vi.fn()),
  jwtVerify: vi.fn().mockResolvedValue({ payload: { sub: "user-1" } }),
}));

vi.mock("jose", () => joseMocks);

const accessEnv = {
  CF_ACCESS_AUD: "workshop-audience",
  CF_ACCESS_ISS: "https://team.cloudflareaccess.com",
};

describe("verifyCfAccessJwt", () => {
  it("reuses the remote JWK set for requests with the same issuer", async () => {
    const request = new Request("https://workshop.example/api", {
      headers: { "cf-access-jwt-assertion": "signed-token" },
    });
    const otherEnv = {
      ...accessEnv,
      CF_ACCESS_ISS: "https://other-team.cloudflareaccess.com",
    };

    await verifyCfAccessJwt(request, accessEnv);
    await verifyCfAccessJwt(request, accessEnv);
    await verifyCfAccessJwt(request, otherEnv);

    expect(joseMocks.createRemoteJWKSet).toHaveBeenCalledTimes(2);
    expect(joseMocks.createRemoteJWKSet).toHaveBeenNthCalledWith(
      1, new URL("https://team.cloudflareaccess.com/cdn-cgi/access/certs"),
    );
    expect(joseMocks.createRemoteJWKSet).toHaveBeenNthCalledWith(
      2, new URL("https://other-team.cloudflareaccess.com/cdn-cgi/access/certs"),
    );
  });

  it("rejects missing and invalid assertions", async () => {
    const requestWithoutToken = new Request("https://workshop.example/api/client-errors");
    const verifier = vi.fn();
    const missing = await verifyCfAccessJwt(requestWithoutToken, accessEnv, verifier);
    expect(missing).toBeNull();
    expect(verifier).not.toHaveBeenCalled();

    const requestWithToken = new Request("https://workshop.example/api/client-errors", {
      headers: { "cf-access-jwt-assertion": "invalid" },
    });
    verifier.mockRejectedValue(new Error("invalid signature"));
    const invalid = await verifyCfAccessJwt(requestWithToken, accessEnv, verifier);
    expect(invalid).toBeNull();
  });

  it("returns claims only after verification", async () => {
    const request = new Request("https://workshop.example/api", {
      headers: { "cf-access-jwt-assertion": "signed-token" },
    });
    const verifier = vi.fn().mockResolvedValue({
      sub: "user-1", email: "person@example.com",
    });

    await expect(verifyCfAccessJwt(request, accessEnv, verifier)).resolves.toEqual({
      sub: "user-1", email: "person@example.com",
    });
  });
});

describe("verifyCfAccessJwt audience", () => {
  // A fresh issuer, so the JWK set cached by the tests above is not reused.
  const issuer = "https://migrating-team.cloudflareaccess.com";
  const env = { CF_ACCESS_AUD: "new-audience", CF_ACCESS_ISS: issuer };
  const withPrevious = { ...env, CF_ACCESS_AUD_PREVIOUS: "old-audience" };
  let mint: (aud: string) => Promise<Request>;

  beforeAll(async () => {
    const jose = await vi.importActual<typeof Jose>("jose");
    const { publicKey, privateKey } = await jose.generateKeyPair("ES256");
    const jwks = jose.createLocalJWKSet({ keys: [await jose.exportJWK(publicKey)] });
    joseMocks.createRemoteJWKSet.mockReturnValueOnce(jwks);
    joseMocks.jwtVerify.mockImplementation(jose.jwtVerify);
    mint = async (aud) => new Request("https://workshop.example/api", {
      headers: {
        "cf-access-jwt-assertion": await new jose.SignJWT({ sub: "user-1" })
          .setProtectedHeader({ alg: "ES256" })
          .setIssuer(issuer)
          .setAudience(aud)
          .setExpirationTime("5m")
          .sign(privateKey),
      },
    });
  });

  afterAll(() => {
    joseMocks.jwtVerify.mockResolvedValue({ payload: { sub: "user-1" } });
  });

  it("accepts a token for CF_ACCESS_AUD", async () => {
    await expect(verifyCfAccessJwt(await mint("new-audience"), env))
      .resolves.toMatchObject({ sub: "user-1" });
    await expect(verifyCfAccessJwt(await mint("new-audience"), withPrevious))
      .resolves.toMatchObject({ sub: "user-1" });
  });

  it("accepts a token for CF_ACCESS_AUD_PREVIOUS only while it is set", async () => {
    const previous = await mint("old-audience");
    await expect(verifyCfAccessJwt(previous.clone(), env)).resolves.toBeNull();
    await expect(verifyCfAccessJwt(previous.clone(), withPrevious))
      .resolves.toMatchObject({ sub: "user-1" });
    const { CF_ACCESS_AUD: _, ...previousAlone } = withPrevious;
    await expect(verifyCfAccessJwt(previous, previousAlone)).resolves.toBeNull();
  });

  it("rejects an unrelated audience even while CF_ACCESS_AUD_PREVIOUS is set", async () => {
    await expect(verifyCfAccessJwt(await mint("other-audience"), withPrevious))
      .resolves.toBeNull();
  });
});

describe("accessRateLimitKey", () => {
  it("uses the verified subject and hashes email only as a fallback", async () => {
    await expect(accessRateLimitKey({ sub: "user-1", email: "person@example.com" }))
      .resolves.toBe("access-sub:user-1");
    const emailKey = await accessRateLimitKey({ email: "person@example.com" });
    expect(emailKey).toMatch(/^access-email:[0-9a-f]{64}$/);
    expect(emailKey).not.toContain("person@example.com");
  });
});
