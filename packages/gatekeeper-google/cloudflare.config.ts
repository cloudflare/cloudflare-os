import {
  DEFAULT_GATEKEEPER_WRANGLER, OBSERVABILITY, bindings, defineGadgetsWorker,
  type DurableObjectMigration,
} from "@gadgets/scripts/worker-config";

/**
 * No `vars`: `GOOGLE_DRIVE_ACCESS` (`write`, the default, or `read`) has an in-code default. A
 * deployment sets it to `read` to keep every Google Drive connection read-only. So has `PDF_OCR`,
 * which a deployment sets to `false` to have no PDF page read by a vision model.
 */
export default defineGadgetsWorker({
  name: "gatekeeper-google",
  entrypoint: ".wrangler/validate/src/google.ts",
  compatibilityFlags: ["allow_irrevocable_stub_storage", "nodejs_als"],
  observability: OBSERVABILITY,
  // What a PDF's text asks of the model, of Google and of the renderer while it is read counts
  // against the one invocation that returned it, and the default 10,000 is fewer than a long
  // scan's bands: 2,000 closely written pages are 16,000 model calls before any is made again.
  limits: { subrequests: 100_000 },
  env: {
    // Workers AI's `toMarkdown()`, which converts Drive PDFs to text. It always runs remotely, so
    // `pnpm dev-server` keeps it only with --use-workers-ai-binding.
    AI: bindings.ai(),
    // The Worker that renders the pages of a scanned PDF for readPdf() to have them transcribed.
    PDF_RENDERER: bindings.worker({ worker: "pdf-renderer", exportName: "PdfRenderer" }),
  },
});

export const wrangler = DEFAULT_GATEKEEPER_WRANGLER;

export const migrations: DurableObjectMigration[] = [
  { tag: "v0", new_sqlite_classes: ["UserAccount", "GmailGatekeeperImpl"] },
  { tag: "v1", new_sqlite_classes: ["BigQueryGatekeeperImpl"] },
  { tag: "v2", new_sqlite_classes: ["GoogleCalendarGatekeeperImpl"] },
  { tag: "v3", new_sqlite_classes: ["GoogleSheetsGatekeeperImpl"] },
  { tag: "v4", new_sqlite_classes: ["GoogleDriveGatekeeperImpl", "GoogleDocGatekeeperImpl"] },
  { tag: "v5", new_sqlite_classes: ["GoogleChatGatekeeperImpl"] },
  { tag: "v6", new_sqlite_classes: ["ChatHookDriver"] },
  { tag: "v7", new_sqlite_classes: ["GmailHookDriver"] },
  { tag: "v8", new_sqlite_classes: ["GoogleSlidesGatekeeperImpl"] },
  { tag: "v9", new_sqlite_classes: ["GoogleGroupGatekeeperImpl"] },
  { tag: "v10", new_sqlite_classes: ["SharedItemGatekeeperImpl"] },
];
