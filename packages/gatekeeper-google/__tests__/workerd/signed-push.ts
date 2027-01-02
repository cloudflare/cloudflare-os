// Google's signed Pub/Sub pushes, sent to the worker's own fetch handler.

import {SELF} from "cloudflare:test";
import {SignJWT, exportJWK, generateKeyPair} from "jose";
import {beforeAll} from "vitest";

const PUSH_ACCOUNT = "push@test.iam.gserviceaccount.com";
export const PUSH_URL = "http://localhost:8787/gatekeeper/google/pubsub";

let signingKey: CryptoKey;
/** What Google answers for the keys its pushes are signed with. */
export let pushKeys: unknown;

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  signingKey = keys.privateKey;
  pushKeys = {keys: [{...await exportJWK(keys.publicKey), kid: "test", alg: "RS256", use: "sig"}]};
});

/** Pushes `message`, signed for the deployment's push account and address, and returns the status answered. */
export async function pushSigned(
    message: object, {audience = PUSH_URL, email = PUSH_ACCOUNT}: {audience?: string; email?: string} = {}): Promise<number> {
  const token = await new SignJWT({email, email_verified: true})
    .setProtectedHeader({alg: "RS256", kid: "test"})
    .setIssuer("https://accounts.google.com").setAudience(audience)
    .setIssuedAt().setExpirationTime("5m")
    .sign(signingKey);
  const response = await SELF.fetch(PUSH_URL, {
    method: "POST",
    headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
    body: JSON.stringify({message}),
  });
  return response.status;
}
