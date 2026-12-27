import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareAuthUnavailableError, createCloudflareClient } from "../src/cloudflare-client";
import { classifyCloudflarePreDispatchError, runCloudflareMutation } from "../src/platform-api";
import { WorkerScriptApi } from "../src/worker-script-api";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DEPLOYMENTS = "/accounts/{account_id}/workers/scripts/{script_name}/deployments";
const path = { account_id: ACCOUNT, script_name: "edge" };
const body = { strategy: "percentage" as const, versions: [{ version_id: "v1", percentage: 100 }] };
const refusal = (...codes: number[]) => ({
  success: false,
  errors: codes.map((code) => ({ code, message: "CANARY" })),
});
const seventeen = [10021, ...Array.from({ length: 15 }, (_, i) => 20001 + i), 971];
const reply = (status: number, body: unknown) => () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const caught = (call: Promise<unknown>): Promise<Error> =>
  call.then(
    () => expect.unreachable("the call must fail"),
    (e: Error) => e,
  );
const stub = (make: () => Response) => {
  const mock = vi.fn(async () => make());
  vi.stubGlobal("fetch", mock);
  return mock;
};
const deploy = (options?: { forbiddenMessage?: string }, at = path, mode?: "read") => {
  const client = createCloudflareClient("tok", undefined, { mode: mode ?? "write" });
  return caught(runCloudflareMutation(() => client.post(DEPLOYMENTS, { path: at, body }), options));
};
const outcome = (err: Error) =>
  err instanceof ActionApplyError
    ? "refused"
    : err instanceof ActionOutcomeUnknownError
      ? "unknown"
      : "retryable";

afterEach(() => vi.unstubAllGlobals());

describe("Cloudflare write outcomes", () => {
  it.each<[string, number, unknown, string, string]>([
    ["permission refusal", 403, refusal(10023), "refused", "refused"],
    ["permission refusal on a 401", 401, refusal(10023), "refused", "refused"],
    ["rejected credential on a 403", 403, refusal(6003), "retryable", "retryable"],
    ["403 with more codes than are read", 403, refusal(...seventeen), "retryable", "retryable"],
    ["200 with more codes than are read", 200, refusal(...seventeen), "retryable", "retryable"],
    ["refusal in a 200", 200, refusal(99999), "refused", "refused"],
    ["rate limit in a 200", 200, refusal(971), "retryable", "retryable"],
    ["403 without an error envelope", 403, "<html>CANARY</html>", "retryable", "retryable"],
    ["empty 403", 403, "", "retryable", "retryable"],
    ["rate limit", 429, refusal(10000), "retryable", "retryable"],
    ["routing failure", 404, refusal(7003), "retryable", "retryable"],
    ["404 without a known code", 404, "not json", "retryable", "retryable"],
    [
      "accepted but not applied",
      202,
      // A body that would pass with a 200, so only the status can fail it.
      { success: true, errors: [], messages: [], result: { id: "11111111-2222-4333-8444-555555555555" } },
      "unknown",
      "retryable",
    ],
    ["empty 202", 202, "", "unknown", "retryable"],
    ["redirect with a rate-limit code", 303, refusal(971), "unknown", "retryable"],
    ["timeout", 408, refusal(971), "unknown", "retryable"],
    ["server error", 502, "bad gateway", "unknown", "retryable"],
    ["malformed success", 200, "<html>CANARY</html>", "unknown", "retryable"],
  ])("%s", async (_name, status, answer, sent, before) => {
    const mock = stub(reply(status, answer));
    const err = await deploy();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(outcome(err)).toBe(sent);
    expect(err.message).not.toContain("CANARY");
    const read = await caught(
      createCloudflareClient("tok").get(DEPLOYMENTS, { path }),
    );
    expect(outcome(classifyCloudflarePreDispatchError(read))).toBe(before);
  });

  it("reports a lost connection as unknown and an unavailable token as retryable", async () => {
    stub(() => {
      throw new TypeError("socket hang up");
    });
    expect(outcome(await deploy())).toBe("unknown");
    const noToken = new CloudflareAuthUnavailableError("no token");
    expect(await caught(runCloudflareMutation(() => Promise.reject(noToken)))).toBe(noToken);
  });

  it("leaves a Worker change retryable when no token could be fetched for it", async () => {
    const mock = stub(reply(200, ""));
    const api = new WorkerScriptApi(() => Promise.reject(new Error("CANARY")), ACCOUNT, "a".repeat(32));
    for (const write of [() => api.uploadVersion({}), () => api.deployVersion("edge", "v1", "Ship")]) {
      const err = await caught(runCloudflareMutation(write));
      expect(outcome(err)).toBe("retryable");
      expect(err.message).not.toContain("CANARY");
    }
    expect(mock).not.toHaveBeenCalled();
  });

  it.each([
    [200, "unknown"],
    [400, "refused"],
    [403, "retryable"],
    [404, "retryable"],
  ])("classifies a %i whose body cannot be read as %s", async (status, sent) => {
    const broken = () => new ReadableStream({ start: (c) => c.error(new Error("CANARY")) });
    stub(() => new Response(broken(), { status }));
    const err = await deploy();
    expect(outcome(err)).toBe(sent);
    expect(err.message).not.toContain("CANARY");
  });

  it("refuses a request the client never sent", async () => {
    const mock = stub(reply(200, ""));
    const readOnly = await deploy(undefined, path, "read");
    expect(readOnly.message).toContain("Read-only Cloudflare API client refused");
    expect(outcome(readOnly)).toBe("refused");
    expect(outcome(await deploy(undefined, { ...path, script_name: ".." }))).toBe("refused");
    expect(mock).not.toHaveBeenCalled();
  });

  it("names the missing permission only when Cloudflare confirmed it", async () => {
    const forbiddenMessage = "Needs Workers Admin";
    stub(reply(403, refusal(10023)));
    expect((await deploy({ forbiddenMessage })).message).toBe(forbiddenMessage);
    stub(reply(403, refusal(10000)));
    expect((await deploy({ forbiddenMessage })).message).not.toBe(forbiddenMessage);
  });
});
