// Shows a waiting upload next to the code that is live. That code may not go on the approval card,
// which outlives the connection, so it is read again and recorded each time someone looks.

import { NotSent, type GateCaller, type GateSession } from "@gadgets/gatekeeper-http";
import type { Json, ReadCloudflare } from "./change";
import { anchorOf, CHANGES, type Changes, type FileId, type SavedChange } from "./changes";
import type { Comparison } from "./compare";
import { liveState } from "./deployments";
import type { UploadedFile } from "./form";
import { disclosed, type PinnedBinding } from "./resources";

export type ChangePreview =
  /** `stale` when something else went live since, so that approving the change will not send it. */
  | ({ state: "waiting"; title: string; stale: boolean } & Comparison)
  /** Approved, denied or never there. */
  | { state: "settled" }
  | { state: "unavailable"; reason: string };

/**
 * What the preview's own code calls on the connection's session. Not in `workers-types.d.ts`, which
 * is what an agent is told.
 */
export interface ChangePreviewReads {
  /** Compares the waiting change that `ActionDescription.location` names with what is live now. */
  previewChange(anchor: string): Promise<ChangePreview>;
}

export type PreviewOptions = {
  session: GateSession<Changes>;
  binding: PinnedBinding;
  /** Every change waiting for a decision, whichever chat asked for it, and its sign-in. */
  waiting: { id: number; change: SavedChange; files: FileId[]; generation: string | undefined }[];
  /** The sign-in the account has now. */
  generation(): Promise<string>;
  loadFiles(id: number): Promise<UploadedFile[]>;
  readVia(gate: GateCaller): ReadCloudflare;
};

const unavailable = (reason: string): ChangePreview => ({ state: "unavailable", reason });

async function compare(
  id: number,
  { kind, payload: write }: SavedChange,
  read: ReadCloudflare,
  loadFiles: PreviewOptions["loadFiles"],
): Promise<ChangePreview> {
  const url = new URL(write.url);
  const now = await liveState(url, read);
  if (now.facts.Worker !== write.state.facts.Worker) {
    return unavailable("The Worker this was asked for is gone, so approving it will not send it.");
  }
  if (now.live.length > 1) {
    return unavailable(
      "Visitors are now split between versions, so there is no one version to compare with. " +
        "Approving this will not send it.",
    );
  }
  const comparison = await CHANGES[kind].compare!({
    url,
    body: JSON.parse(write.body) as Json,
    files: await loadFiles(id),
    live: now.live,
    read,
  });
  const stale = JSON.stringify(now.facts) !== JSON.stringify(write.state.facts);
  return { state: "waiting", title: write.title, stale, ...comparison };
}

/** Compares one waiting change with what is live, for everyone who may see the live code. */
export async function previewChange(anchor: string, options: PreviewOptions): Promise<ChangePreview> {
  let found: PreviewOptions["waiting"][number] | undefined;
  for (const one of options.waiting) {
    const { kind, payload } = one.change;
    if (CHANGES[kind].compare && (await anchorOf(payload, one.files)) === anchor) found = one;
  }
  if (!found) return { state: "settled" };
  const { change, generation } = found;
  const write = change.payload;
  let compared = false;
  try {
    // Approving it is refused for good, so live code would be read and recorded for nothing.
    if (generation !== (await options.generation())) {
      return unavailable(
        "The Cloudflare account was disconnected or reconnected after this was asked for, so " +
          "approving it will not send it. Deny it, and ask for it again if it is still wanted.",
      );
    }
    return await options.session.readTogether(async (gate) => {
      const answer = await compare(found.id, change, options.readVia(gate), options.loadFiles);
      compared = true;
      return {
        report: {
          title: "Live code that a waiting change was compared with",
          description: `Shown in the preview of "${write.title}". Nothing was changed.`,
          subresources: disclosed(options.binding, {
            workers: [write.state.facts.Worker!],
            source: true,
          }),
        },
        answer,
      };
    });
  } catch (error) {
    if (compared) {
      return unavailable(
        "Not everyone in this workspace can be shown to have access to this Worker's code, so it is " +
          "not compared here. The approval card shows what the upload sends. It may cut long files, and " +
          "names any file not shown in full.",
      );
    }
    // The cause is not logged or shown: it can quote the live code.
    return unavailable(
      error instanceof NotSent ? `${error.message}.` : "What is live now could not be read. Try again.",
    );
  }
}
