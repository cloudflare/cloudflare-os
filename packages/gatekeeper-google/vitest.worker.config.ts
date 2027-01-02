import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { kCurrentWorker } from "miniflare";
import { defineConfig } from "vitest/config";
import deployed from "./cloudflare.config.ts";
import { textModules } from "./vitest.text-modules.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;

/**
 * The Chat app's service-account key pair: fresh, since the token endpoint is mocked. Tests get the
 * public half (`inject("chatAppPublicKey")`) to check what the worker signed with the private one.
 */
const CHAT_APP_KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

/**
 * Workerd coverage for Google resource configurators and the Gmail, Chat, Calendar and BigQuery
 * Durable Objects, and for the Drive, Docs, Sheets and Slides observer checks.
 */
export default defineConfig({
  plugins: [
    textModules,
    // The tests' program, which holds the PDF renderer's entrypoint the pool's Worker exports: a
    // class outside the program is not given its validators, and refuses to be loaded without.
    capnwebValidate({ tsconfig: "tsconfig.test.json" }),
    cloudflareTest({
      main: "./__tests__/workerd/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        // The pool takes its module rules from here, not from the Worker's configuration, and the
        // PDF renderer's PDFium build is imported as a compiled WebAssembly module.
        modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm"] }],
        // The PDF renderer, which the pool's Worker exports beside the gatekeeper.
        serviceBindings: {
          PDF_RENDERER: { name: kCurrentWorker, entrypoint: "PdfRenderer" },
          // Workers AI cannot run in the pool: a fake answers the fetches the gatekeeper makes of it.
          AI: { name: kCurrentWorker, entrypoint: "FakeAi" },
        },
        bindings: {
          // Of the Chat app's own Cloud project, whose number starts an OAuth client's ID.
          CLIENT_ID: "1234567890-test.apps.googleusercontent.com", CLIENT_SECRET: "test-secret",
          PUBSUB_CHAT_TOPIC: "projects/test/topics/chat", PUBSUB_GMAIL_TOPIC: "projects/test/topics/gmail",
          PUBSUB_PUSH_SERVICE_ACCOUNT: "push@test.iam.gserviceaccount.com",
          CHAT_APP_PROJECT_NUMBER: "1234567890",
          CHAT_APP_SERVICE_ACCOUNT_JSON: JSON.stringify({
            client_email: "bot@test.iam.gserviceaccount.com", private_key: CHAT_APP_KEYS.privateKey,
          }),
        },
        durableObjects: {
          BigQueryGatekeeperImpl: {className: "BigQueryGatekeeperImpl", useSQLite: true},
          ChatHookDriver: {className: "ChatHookDriver", useSQLite: true},
          GmailGatekeeperImpl: {className: "GmailGatekeeperImpl", useSQLite: true},
          GmailHookDriver: {className: "GmailHookDriver", useSQLite: true},
          GoogleCalendarGatekeeperImpl: {className: "GoogleCalendarGatekeeperImpl", useSQLite: true},
          GoogleChatGatekeeperImpl: {className: "GoogleChatGatekeeperImpl", useSQLite: true},
          GoogleDocGatekeeperImpl: {className: "GoogleDocGatekeeperImpl", useSQLite: true},
          GoogleDriveGatekeeperImpl: {className: "GoogleDriveGatekeeperImpl", useSQLite: true},
          GoogleSheetsGatekeeperImpl: {className: "GoogleSheetsGatekeeperImpl", useSQLite: true},
          GoogleSlidesGatekeeperImpl: {className: "GoogleSlidesGatekeeperImpl", useSQLite: true},
          GoogleTasksGatekeeperImpl: {className: "GoogleTasksGatekeeperImpl", useSQLite: true},
          TestHooks: {className: "TestHooks", useSQLite: true},
          UserAccount: {className: "UserAccount", useSQLite: true},
        },
      },
    }),
  ],
  test: {
    testTimeout: 15_000,
    provide: { chatAppPublicKey: CHAT_APP_KEYS.publicKey },
    include: [
      "__tests__/workerd/account-credentials.test.ts",
      "__tests__/workerd/bigquery-observers.test.ts",
      "__tests__/workerd/calendar-observers.test.ts",
      "__tests__/workerd/chat-actions.test.ts",
      "__tests__/workerd/chat-app.test.ts",
      "__tests__/workerd/chat-hooks.test.ts",
      "__tests__/workerd/chat-observers.test.ts",
      "__tests__/workerd/configurators.test.ts",
      "__tests__/workerd/drive-pdf.test.ts",
      "__tests__/workerd/gmail-actions.test.ts",
      "__tests__/workerd/gmail-group.test.ts",
      "__tests__/workerd/gmail-hooks.test.ts",
      "__tests__/workerd/gmail-observers.test.ts",
      "__tests__/workerd/gmail-pdf.test.ts",
      "__tests__/workerd/gmail-state.test.ts",
      "__tests__/workerd/pdf-rendering.test.ts",
      "__tests__/workerd/tasks.test.ts",
      "__tests__/workerd/workspace-observers.test.ts",
    ],
    setupFiles: ["@gadgets/scripts/assert-workerd"],
    // Vitest's module cache hands `.txt` modules back under ids `textModules` cannot read, so
    // every run after the first would fail.
    fsModuleCache: false,
  },
});
