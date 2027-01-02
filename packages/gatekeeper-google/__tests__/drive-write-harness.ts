/**
 * What the suites of the Drive writes share: mocks of the Drive calls a write makes, and one set
 * of writes bound over an in-memory journal. What Drive holds and answers stays in each suite.
 */

import { ActionJournal, type ActionSet, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
import { vi, type Mock } from "vitest";
import { DriveApiRequestError, type DriveApi } from "../src/drive-api";
import type { DriveWritesHost, WriteAttempt } from "../src/drive-writes";
import { FakeKv } from "./fake-kv";

export const RATE_LIMITED =
  "Google Drive is limiting requests from this account. Approve it again in a minute.";

/** Drive's answer to a send whose outcome it leaves open. */
export const unconfirmed = () => new DriveApiRequestError(503, "backendError");
/** Drive's refusal of a token that lacks the scope a request needs. */
export const missingScope = () => new DriveApiRequestError(403, "insufficientPermissions");

/** A call the write under test does not make. */
export const unexpected = async (): Promise<never> => {
  throw new Error("Unexpected call");
};

/** The Docs API, for writes that send nothing through it. */
export const NO_DOCS: DriveWritesHost["docs"] = {
  getDocumentWithSuggestions: unexpected, getRevisionId: unexpected, insertComment: unexpected,
  suggest: unexpected, replyToSuggestion: unexpected,
};

const WRITE_CALLS = [
  "getScopeNodes", "getComment", "listComments", "listReplies", "createComment", "createReply",
  "listPermissions", "createPermission", "updatePermission", "deletePermission", "swapParent",
  "renameFile", "copyFile", "findByToken", "getConversionSource", "getMaxImportSize", "openExport",
  "upload", "findNamed", "getContentVersion", "keepRevision",
] as const satisfies readonly (keyof DriveApi)[];
type WriteCall = (typeof WRITE_CALLS)[number];

/** A mock of each Drive call a write can make, which answers as `answers` says or is unexpected. */
export function driveApi(
  answers: Partial<Pick<DriveApi, WriteCall>>,
): { [Call in WriteCall]: Mock<DriveApi[Call]> } {
  return Object.fromEntries(
    WRITE_CALLS.map(call => [call, vi.fn(answers[call] ?? unexpected)])) as never;
}

/** Binds `set` over an in-memory journal, with `host` completed by what no suite varies. */
export function bindWrites<Host extends DriveWritesHost, Writes extends Record<string, unknown>>(
  set: ActionSet<Host, Writes>, host: Omit<Host, "writeRefusal" | "attempts">, kv = new FakeKv(),
) {
  let attempts = new Map<number, WriteAttempt>();
  let refused: string | undefined;
  let described: ActionDescription | undefined;
  let whole = {
    ...host,
    writeRefusal: async () => refused,
    attempts: {
      get: id => attempts.get(id),
      put: (id, attempt) => { attempts.set(id, attempt); },
      delete: id => { attempts.delete(id); },
    } satisfies DriveWritesHost["attempts"],
  } as unknown as Host;
  let journal = new ActionJournal<TaggedAction<Writes>>(kv, { namespace: "drive" });
  let actions = set.bind(journal, whole);
  let queue = {
    submitAction: async (_id: number, description: ActionDescription) => { described = description; },
  };
  let submit = <K extends keyof Writes>(kind: K, payload: Writes[K]) =>
    actions.submit(queue, kind, payload);
  return {
    host: whole, journal, actions, attempts, submit,
    /** Submits one write and returns what its approval shows. */
    async card<K extends keyof Writes>(kind: K, payload: Writes[K]): Promise<ActionDescription> {
      await submit(kind, payload);
      if (!described) throw new Error("nothing was described");
      return described;
    },
    /** Applies an action, answering `null` when it applied and the failure's message otherwise. */
    apply: (id: number): Promise<string | null> =>
      actions.apply(id).then(() => null, (error: Error) => error.message),
    /** Sets what the binding's write refusal answers from here on. */
    refuse(message: string | undefined): void { refused = message; },
  };
}
