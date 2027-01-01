// Approving one Cloudflare change through the real Workshop and the real Cloudflare gatekeeper, with
// only Cloudflare itself faked. The Workshop applies a chat's earlier changes before the one a user
// approves, and here the earlier one can move visitors to another version, so what is checked is
// what reached Cloudflare after a click on one card.

import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Overseer } from "@gadgets/workshop-shared/api";
import { startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter, type ChatCompletionStep } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp, waitFor, waitForIdleChat } from "../src/rpc-client.js";
import {
  ACCOUNT_WORKERS_URL, cloudflareGatekeeper, connectCloudflare, FakeCloudflare,
} from "./cloudflare-fake.js";

let cloudflare = new FakeCloudflare();
const models = scriptedModelRouter();
const network = new NetworkInterceptor({
  handlers: [models.handler, (...asked) => cloudflare.handler(...asked)],
});
let harness: Harness;

beforeAll(async () => {
  network.install();
  harness = await startHarness({ gatekeepers: [cloudflareGatekeeper()], enableGadgetExecution: true });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

const script = (id: string, command: string): ChatCompletionStep => ({
  toolCall: { id, name: "executeCode", arguments: { code: `export default async function(self, env) {
    const { stdout, stderr } = await env.CLOUDFLARE_WORKERS.run(${JSON.stringify(command)});
    console.log(stdout + stderr);
  }` } },
});

const [LIVE, OLDER] = cloudflare.versions.map(({ id }) => id);
const ROLLBACK = "cf workers deployments create --worker shop --strategy percentage " +
  `--versions '[{"version_id":"${OLDER}","percentage":100}]'`;
/** An upload as `cf` takes it: a Build Output folder, with nothing left to build. */
const uploadOf = (code: string) => `out=.cloudflare/output/v1/workers/default; mkdir -p $out/bundle
echo '{"buildContext":{"isPreview":false}}' > .cloudflare/output/v1/config.json
echo '${JSON.stringify({
  name: "shop",
  compatibilityDate: "2026-01-01",
  env: {},
  manifest: { type: "partial", mainModule: "main.js", modules: {} },
})}' > $out/worker.config.json
echo '${code}' > $out/bundle/main.js
cf workers versions create --prebuilt --message "Fix totals"`;
const UPLOAD = uploadOf("export default { fetch: () => new Response(\"fixed\") };");

/** A chat connected to the whole account, in which the agent's turns are `steps`. */
async function chatWith(stack: DisposableStack, steps: ChatCompletionStep[]) {
  cloudflare = new FakeCloudflare();
  const model = models.script(steps);
  const [username] = nextUsernames("cloudflare");
  const api = stack.use(await signUp(stack.use(connect(harness.url)), username!));
  await api.addModel(model.userModel.profile, model.userModel.config);
  const account = await connectCloudflare(harness, api);
  const ws = stack.use(await api.newWorkspace());
  const connection = stack.use((await ws.newGatekeeper(account.id, ACCOUNT_WORKERS_URL))!);
  const capsule = {
    position: 4, length: ACCOUNT_WORKERS_URL.length, gatekeeperId: await connection.getId(),
    description: await connection.describe(), vendorId: "cloudflare",
  };
  let chatId: number | undefined;
  return {
    ws,
    /** Sends a message, and waits for the turn it starts to end. */
    async say(text: string) {
      const before = model.requests.length;
      if (chatId === undefined) {
        chatId = await ws.newChat(`Use ${ACCOUNT_WORKERS_URL}. ${text}`, SCRIPTED_MODEL_ID, "auto",
          { capsules: [capsule] });
      } else {
        await ws.sendChatMessage(chatId, text, SCRIPTED_MODEL_ID);
      }
      await waitFor("the turn", async () => model.requests.length > before || null);
      await waitForIdleChat(ws, chatId);
    },
    /** What the model was last told, such as what a script printed. */
    told: () => JSON.stringify(model.requests.at(-1)),
  };
}

/** The cards that wait for the user, oldest first. */
const cards = async (ws: RpcStub<Overseer>) =>
  (await ws.listActions({ filter: "pending" })).entries
    .toSorted((a, b) => a.id - b.id)
    .map(({ id, description }) => ({ id, title: description.title }));

// The newest first, as that is the card that used to send the others.
it("sends only what the approved card says, when one script asks for a rollback and an upload", async () => {
  using stack = new DisposableStack();
  const { ws, say } = await chatWith(stack, [script("both", `${ROLLBACK}\n${UPLOAD}`), { text: "Asked." }]);
  await say("Roll back, and prepare a fix.");

  for (const { id, title } of (await cards(ws)).toReversed()) {
    const before = cloudflare.changes.length;
    await ws.approveAction(id).catch(() => undefined);
    const sent = cloudflare.changes.slice(before);
    expect(sent, `approving ${title}`).toEqual([title.startsWith("Upload") ? "upload main.js" : `deploy ${OLDER}`]);
  }
  expect(cloudflare.changes).toEqual([`deploy ${OLDER}`]);
});

it("lets a user drop a rollback for an upload, without ever rolling back", async () => {
  using stack = new DisposableStack();
  // A turn that queues a change stops there. One whose change is refused goes on.
  const { ws, say, told } = await chatWith(stack, [
    script("rollback", ROLLBACK),
    script("early", UPLOAD), { text: "Deny the rollback first." },
    script("again", UPLOAD), { text: "Uploaded." },
  ]);
  await say("Roll back.");
  const [rollback] = await cards(ws);
  await say("No, upload a fix.");
  await waitFor("the refusal to be read", async () => told().includes("still waits for the user") || null);
  expect(await cards(ws)).toEqual([rollback]);

  await ws.rejectAction(rollback!.id);
  await say("I denied the rollback.");
  const [upload, ...others] = await waitFor("the upload's card", async () => {
    const waiting = await cards(ws);
    return waiting.length ? waiting : null;
  });
  expect(others).toEqual([]);
  await ws.approveAction(upload!.id);
  expect(cloudflare.changes).toEqual(["upload main.js"]);
  expect(cloudflare.live()).toBe(LIVE);
});
