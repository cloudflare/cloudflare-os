import { expect, test } from "vitest";
import { cleanEnvironment, testVariables } from "../scripts/conformance/environment";

const AMBIENT = {
  PATH: "/bin",
  HOME: "/Users/dev",
  XDG_CONFIG_HOME: "/Users/dev/.config",
  CLOUDFLARE_ACCOUNT_ID: "a-real-account",
  CLOUDFLARE_API_TOKEN: "a-real-token",
  CLOUDFLARE_API_KEY: "a-real-key",
  CLOUDFLARE_OAUTH_CLIENT_SECRET: "a-real-secret",
  CF_API_TOKEN: "a-real-token",
};

test("a conformance run starts without the developer's credentials or home directory", () => {
  const started = cleanEnvironment(AMBIENT, "/tmp/home");
  expect(started).toEqual({
    PATH: "/bin",
    TMPDIR: undefined,
    HOME: "/tmp/home",
    XDG_CONFIG_HOME: "/tmp/home/.config",
  });
  expect(testVariables(started)).toEqual([]);
});

test("a conformance command gets only the variables a test sets for it", () => {
  const set = { CLOUDFLARE_ACCOUNT_ID: "some-account-id", CLOUDFLARE_API_TOKEN: "some-api-token" };
  expect(testVariables({ ...AMBIENT, ...set })).toEqual(Object.entries(set));
});
