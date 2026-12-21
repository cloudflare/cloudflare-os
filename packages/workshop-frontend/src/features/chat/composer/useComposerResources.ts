import { useEffect, useRef, useState } from "react";
import type { RpcPromise, RpcStub } from "capnweb";
import type { GatekeeperClient, Overseer, WorkpieceId } from "@gadgets/workshop-shared/api";
import type { ResourceDescription } from "@gadgets/workshop-shared/gatekeeper";
import { preflightConnectNotice } from "@gadgets/workshop-shared/connect-preflight";
import { normalizeResourceUrl } from "../../../resourceMatching";
import {
  isCuredByReplacementSession,
  isTransientRpcError,
  rpcFailureDescription,
} from "../../../rpcErrors";
import {
  insertComposerCapsule,
  refineComposerResourceUrl,
  replaceComposerUrlWithCapsule,
  type ComposerCapsule,
  type ComposerDocument,
  type ComposerSelection,
  type ComposerUrlRange,
} from "./composerDocument";
import type {
  CommitDocumentEditOptions,
  ComposerDocumentSnapshot,
} from "./draft/useComposerDraft";

const URL_REGEX = /https?:\/\/[^\s)>\]]*/g;

type CommittedTransition<T extends { document: ComposerDocument }> =
  (T & { documentRevision: number; editRevision: number }) | null;

type ActiveResourceUrl = ComposerUrlRange & {
  snapshot: ComposerDocumentSnapshot;
};

/** The connection the URL picker chose for a URL: an account, and the resource of its vendor. */
export type ComposerResourceResolution = {
  accountId: number;
  vendorId: string;
  /** The `SupportedResource.urlPattern` the URL was matched to. */
  resourceUrlPattern: string;
  resourceTypeId?: string;
};

/** A URL the attach modal was opened to configure, and the connection the picker chose for it. */
export type ComposerAttachModalPrefill = {
  url: string;
  resolution: ComposerResourceResolution;
};

/** A connection created for a pasted URL, with its id when that came back with the create. */
export type CreatedCapsuleGatekeeper = {
  gatekeeper: RpcStub<GatekeeperClient<any>>;
  id?: WorkpieceId;
};

/**
 * Creates the connection for a pasted URL, its id pipelined onto the create as the attach modal
 * does: adding a connection restarts the workspace about 100 ms after it commits whenever a
 * "build" collaborator is live, and a separate getId() round trip from a distant client arrives
 * after that. Null when no connection was created.
 */
export const newCapsuleGatekeeper = async (
  overseer: RpcStub<Overseer>,
  accountId: number,
  url: string,
): Promise<CreatedCapsuleGatekeeper | null> => {
  const created = overseer.newGatekeeper(accountId, url) as RpcPromise<GatekeeperClient<any>>;
  const [gatekeeper, id] = await Promise.allSettled([created, created.getId()]);
  if (gatekeeper.status === "rejected") throw gatekeeper.reason;
  if (!gatekeeper.value) return null;
  return { gatekeeper: gatekeeper.value, id: id.status === "fulfilled" ? id.value : undefined };
};

// Where a capsule the attach modal creates goes: at a caret position, or in place of a URL.
type AttachTarget =
  | { type: "position"; snapshot: ComposerDocumentSnapshot; position: number }
  | { type: "url"; source: ActiveResourceUrl };

const PROMPT_CHANGED_MESSAGE = "The prompt changed before the resource could be added";
const WAIT_FOR_PENDING_MESSAGE = "Please wait for the resource connection to finish";

type UseComposerResourcesOptions = {
  /**
   * Who is connecting, for the attach modal's warning of what connecting a pasted URL would lock
   * down: a URL with one is not connected directly, and is offered in the attach modal, which
   * shows it again. Without it, pasted URLs are not checked.
   */
  viewerId?: string;
  /** Creates a pasted URL's connection; see newCapsuleGatekeeper(). */
  createCapsuleGatekeeper: (
    accountId: number,
    url: string,
  ) => Promise<CreatedCapsuleGatekeeper | null>;
  /**
   * The workspace's current session. With `deferToReplacementSession`, a new function means a new
   * session: a connection created just before the workspace restarted under it gets its capsule on
   * the replacement.
   */
  getOverseer: () => Promise<RpcStub<Overseer>> | RpcStub<Overseer>;
  /**
   * Whether a restart or a lost connection replaces the session `getOverseer` returns, as the
   * workspace page's does. Home's provisional workspace is never reopened, so there a created
   * connection the old session could not describe is reported and removed instead.
   */
  deferToReplacementSession?: boolean;
  getDocumentSnapshot: () => ComposerDocumentSnapshot;
  commitDocumentEdit: <T extends { document: ComposerDocument }>(
    snapshot: ComposerDocumentSnapshot,
    transition: (current: ComposerDocument) => T | null,
    options?: CommitDocumentEditOptions,
  ) => CommittedTransition<T>;
  capsuleTokenText: (description: ResourceDescription, vendorId?: string) => string;
  onConnectionCreated: () => void;
  /**
   * Puts the caret after an edit. `ifFocused` when the user may have moved on since asking (a
   * capsule placed once the session was replaced): the caret moves only if the composer has focus.
   */
  onSelectionRequest: (
    selection: ComposerSelection,
    documentRevision: number,
    options?: { ifFocused?: boolean },
  ) => void;
  /**
   * Reports a failure. `configure` is offered when a URL could not be connected directly: it opens
   * the attach modal on that URL, whose capsule then replaces it.
   */
  onError: (title: string, description?: string, configure?: () => void) => void;
};

const currentResourceUrl = (
  source: ActiveResourceUrl,
  document: ComposerDocument,
): ComposerUrlRange | null => {
  const originalUrls = [
    ...source.snapshot.document.text.matchAll(/https?:\/\/[^\s)>\]]*/g),
  ];
  const sourceIndex = originalUrls.findIndex((match) =>
    match.index === source.start && match.index + match[0].length === source.end &&
    match[0] === source.text);
  if (sourceIndex < 0) return null;

  const match = [...document.text.matchAll(/https?:\/\/[^\s)>\]]*/g)][sourceIndex];
  if (!match || match[0] !== source.text) return null;
  return { text: match[0], start: match.index, end: match.index + match[0].length };
};

// The first occurrence of `url` outside a capsule, wherever edits have moved it.
const findResourceUrl = (url: string, document: ComposerDocument): ComposerUrlRange | null => {
  for (const match of document.text.matchAll(/https?:\/\/[^\s)>\]]*/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const isCapsule = document.capsules.some((capsule) =>
      start >= capsule.start && end <= capsule.start + capsule.length);
    if (match[0] === url && !isCapsule) return { text: url, start, end };
  }
  return null;
};

const currentPresentationPosition = (
  source: ComposerDocumentSnapshot,
  document: ComposerDocument,
  position: number,
): number | null => {
  if (source.document.formats.length !== document.formats.length) return null;
  let shift = 0;
  for (const [index, previous] of source.document.formats.entries()) {
    const current = document.formats[index];
    if (current.noun !== previous.noun || current.icon !== previous.icon ||
        current.start !== previous.start + shift) {
      return null;
    }
    if (position > previous.start && position < previous.start + previous.length) return null;
    if (position >= previous.start + previous.length) {
      shift += current.length - previous.length;
    }
  }
  return position + shift;
};

const removeUnusedGatekeeper = async (gatekeeper: RpcStub<GatekeeperClient<any>>) => {
  try {
    await gatekeeper.remove();
  } catch (error) {
    console.error("Failed to remove unused resource connection:", error);
  }
};

// A connection whose capsule could not be placed because the workspace restarted under it, and
// the session that last failed to place it. `inFlight` while a session is placing it. Each one
// settles on its own, though no new setup starts while one waits (see openAttachModal).
type PendingCapsule = {
  gatekeeperId: WorkpieceId;
  target: AttachTarget;
  session: UseComposerResourcesOptions["getOverseer"];
  inFlight?: boolean;
};

export const useComposerResources = ({
  viewerId,
  createCapsuleGatekeeper,
  getOverseer,
  deferToReplacementSession = false,
  getDocumentSnapshot,
  commitDocumentEdit,
  capsuleTokenText,
  onConnectionCreated,
  onSelectionRequest,
  onError,
}: UseComposerResourcesOptions) => {
  const [activeUrl, setActiveUrl] = useState<ActiveResourceUrl | null>(null);
  const [attachModal, setAttachModal] = useState<{
    prefill?: ComposerAttachModalPrefill;
  } | null>(null);
  const [isCreatingResource, setIsCreatingResource] = useState(false);
  // A capsule waiting for the replacement session holds Send, like a creation in progress.
  const [awaitingSession, setAwaitingSession] = useState(false);
  const activeUrlRef = useRef(activeUrl);
  const attachTargetRef = useRef<AttachTarget | undefined>(undefined);
  const operationRef = useRef(0);
  const lastScanRef = useRef({ position: -1, text: "", documentRevision: -1 });
  const pendingCapsulesRef = useRef<PendingCapsule[]>([]);
  const mountedRef = useRef(false);
  const getOverseerRef = useRef(getOverseer);
  activeUrlRef.current = activeUrl;
  getOverseerRef.current = getOverseer;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      operationRef.current++;
      attachTargetRef.current = undefined;
      pendingCapsulesRef.current = [];
    };
  }, []);

  const setPendingCapsules = (pending: PendingCapsule[]) => {
    pendingCapsulesRef.current = pending;
    setAwaitingSession(pending.length > 0);
    // Scans made while one waited offered no picker: the same caret may offer one now.
    if (pending.length === 0) lastScanRef.current = { position: -1, text: "", documentRevision: -1 };
  };

  const hideUrl = () => {
    activeUrlRef.current = null;
    setActiveUrl(null);
  };

  const dismissUrl = () => {
    operationRef.current++;
    setIsCreatingResource(false);
    hideUrl();
  };

  const scanAt = (position: number) => {
    const snapshot = getDocumentSnapshot();
    const { document, documentRevision } = snapshot;
    const scanned = lastScanRef.current;
    if (scanned.position === position && scanned.text === document.text &&
        scanned.documentRevision === documentRevision) {
      return;
    }
    lastScanRef.current = { position, text: document.text, documentRevision };

    URL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = URL_REGEX.exec(document.text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (position < start || position > end) continue;
      const isCapsule = document.capsules.some((capsule) =>
        start >= capsule.start && end <= capsule.start + capsule.length);
      if (isCapsule) break;
      // While a capsule waits for the replacement session no URL offers a picker: placing it
      // edits the prompt, which would reject another's placement.
      if (pendingCapsulesRef.current.length > 0) break;

      const previous = activeUrlRef.current;
      if (previous?.text === match[0] && previous.start === start && previous.end === end &&
          previous.snapshot.documentRevision === documentRevision) {
        return;
      }
      const next = { text: match[0], start, end, snapshot };
      activeUrlRef.current = next;
      setActiveUrl(next);
      return;
    }
    hideUrl();
  };

  const replaceUrlWithCapsule = (
    source: ActiveResourceUrl,
    capsule: Omit<ComposerCapsule, "start" | "length">,
  ) => commitDocumentEdit(source.snapshot, (document) => {
    const url = currentResourceUrl(source, document);
    return url && replaceComposerUrlWithCapsule(
      document,
      url,
      capsule,
      capsuleTokenText(capsule.description, capsule.vendorId),
    );
  }, { allowPresentationChanges: true });

  // Puts a created connection's capsule where `target` says. False, reported, when the prompt
  // changed so that it has nowhere to go.
  const placeCapsule = (
    target: AttachTarget,
    capsule: Omit<ComposerCapsule, "start" | "length">,
    selection?: { ifFocused?: boolean },
  ): boolean => {
    const result = target.type === "url"
      ? replaceUrlWithCapsule(target.source, capsule)
      : commitDocumentEdit(target.snapshot, (document) => {
        const position = currentPresentationPosition(target.snapshot, document, target.position);
        return position === null ? null : insertComposerCapsule(
          document,
          position,
          capsule,
          capsuleTokenText(capsule.description, capsule.vendorId),
        );
      }, { allowPresentationChanges: true });
    if (!result) {
      onError(PROMPT_CHANGED_MESSAGE);
      return false;
    }
    onSelectionRequest(
      { start: result.caret, end: result.caret }, result.documentRevision, selection);
    onConnectionCreated();
    return true;
  };

  // Places a pending capsule once the session it was created in has been replaced. The
  // connection is read again through the new session, since the old one's stub died with it.
  const finishPendingCapsule = async (pending: PendingCapsule) => {
    const session = getOverseerRef.current;
    if (!pendingCapsulesRef.current.includes(pending) || pending.inFlight ||
        session === pending.session) {
      return;
    }
    pending.inFlight = true;
    let gatekeeper: RpcStub<GatekeeperClient<any>> | undefined;
    let requeue = false;
    try {
      const overseer = await session();
      gatekeeper = await overseer.getGatekeeperById(pending.gatekeeperId);
      const [description, creationSpec] = await Promise.all([
        gatekeeper.describe(),
        gatekeeper.getCreationSpec(),
      ]);
      if (!mountedRef.current) return;
      const vendorId = creationSpec.type === "gatekeeper" ? creationSpec.vendorId : undefined;
      // The attach modal or picker closed long ago: the user may be typing elsewhere.
      const placed = placeCapsule(
        pending.target,
        { gatekeeperId: pending.gatekeeperId, description, vendorId },
        { ifFocused: true },
      );
      if (!placed) await removeUnusedGatekeeper(gatekeeper);
    } catch (error) {
      if (!mountedRef.current) return;
      // This session need not be the last. A reopen can fail and then recover (a Durable Object
      // reset), and each attempt's stub is published before its open settles; a replacement can
      // also be lost in turn. The next published session tries again. A reset reported once the
      // connection was found came from its vendor, over a session nothing replaces.
      requeue = isCuredByReplacementSession(error) ||
        (gatekeeper === undefined && isTransientRpcError(error));
      if (!requeue) {
        console.error("Failed to add resource after the workspace reconnected:", error);
        onError("Failed to add resource", rpcFailureDescription(error));
        // Found but not described: nothing will use it.
        if (gatekeeper) await removeUnusedGatekeeper(gatekeeper);
      }
    } finally {
      gatekeeper?.[Symbol.dispose]();
      pending.inFlight = false;
      if (requeue) pending.session = session;
      else if (pendingCapsulesRef.current.includes(pending)) {
        setPendingCapsules(pendingCapsulesRef.current.filter((entry) => entry !== pending));
      }
    }
    // A session published while this one failed takes the capsule at once.
    if (requeue) void finishPendingCapsule(pending);
  };

  // Keyed on `getOverseer` alone: a new function is a new session (see the option).
  useEffect(() => {
    for (const pending of pendingCapsulesRef.current) void finishPendingCapsule(pending);
  }, [getOverseer]);

  // Keeps a created connection's capsule for the replacement session, when the failure is one it
  // cures and the connection's id is known. The connection is not removed: it will be used.
  const deferCapsule = async (
    error: unknown,
    target: AttachTarget,
    session: UseComposerResourcesOptions["getOverseer"],
    gatekeeperId: Promise<WorkpieceId | undefined>,
  ): Promise<boolean> => {
    if (!deferToReplacementSession || !isCuredByReplacementSession(error)) return false;
    const id = await gatekeeperId;
    if (id === undefined) return false;
    console.debug("Adding the resource once the session is replaced:", error);
    const pending = { gatekeeperId: id, target, session };
    setPendingCapsules([...pendingCapsulesRef.current, pending]);
    // A picker still open on another URL would start a setup (see scanAt).
    hideUrl();
    // The session may have been replaced already, before this failure arrived.
    void finishPendingCapsule(pending);
    return true;
  };

  const openUrlInAttachModal = (sourceText: string, prefill: ComposerAttachModalPrefill) => {
    if (attachTargetRef.current) return;
    if (pendingCapsulesRef.current.length > 0) {
      // Offered again: the toast that offered it has closed.
      onError(WAIT_FOR_PENDING_MESSAGE, undefined, () => openUrlInAttachModal(sourceText, prefill));
      return;
    }
    // A snapshot taken now, so edits made before the modal opened don't reject its capsule.
    const snapshot = getDocumentSnapshot();
    const url = findResourceUrl(sourceText, snapshot.document);
    if (!url) {
      onError(PROMPT_CHANGED_MESSAGE);
      return;
    }
    attachTargetRef.current = { type: "url", source: { ...url, snapshot } };
    hideUrl();
    setAttachModal({ prefill });
  };

  const createCapsule = async (resolution: ComposerResourceResolution) => {
    const source = activeUrlRef.current;
    if (!source) return;
    const operation = ++operationRef.current;
    const url = normalizeResourceUrl(source.text);
    const configure = () => openUrlInAttachModal(source.text, { url, resolution });
    const session = getOverseerRef.current;
    setIsCreatingResource(true);
    try {
      // Advice only, as in the attach modal: a check that fails says nothing.
      const notice = viewerId === undefined ? undefined : await preflightConnectNotice(
        await getOverseerRef.current(), { resource: { accountId: resolution.accountId, resourceUrl: url } }, viewerId,
      ).catch(() => undefined);
      if (operationRef.current !== operation) return;
      if (notice) {
        onError(notice.title, notice.description, configure);
        return;
      }
      const created = await createCapsuleGatekeeper(resolution.accountId, url);
      if (!created) {
        if (operationRef.current !== operation) return;
        onError("Failed to create resource connection", undefined, configure);
        return;
      }
      const { gatekeeper } = created;
      let kept = false;
      const gatekeeperId = Promise.resolve(created.id ?? gatekeeper.getId());
      try {
        const [id, description] = await Promise.all([gatekeeperId, gatekeeper.describe()]);
        if (operationRef.current !== operation) return;
        dismissUrl();
        kept = placeCapsule(
          { type: "url", source },
          { gatekeeperId: id, description, vendorId: resolution.vendorId },
        );
      } catch (error) {
        if (operationRef.current !== operation) throw error;
        kept = await deferCapsule(
          error, { type: "url", source }, session, gatekeeperId.catch(() => undefined));
        if (!kept) throw error;
        dismissUrl();
      } finally {
        if (!kept) await removeUnusedGatekeeper(gatekeeper);
        gatekeeper[Symbol.dispose]();
      }
    } catch (error) {
      if (operationRef.current !== operation) return;
      console.error("Failed to create capsule:", error);
      onError("Failed to add resource", rpcFailureDescription(error), configure);
    } finally {
      if (operationRef.current === operation) setIsCreatingResource(false);
    }
  };

  const refineUrl = (newUrl: string, placeholderStart: number, placeholderEnd: number) => {
    const source = activeUrlRef.current;
    if (!source) return;
    const result = commitDocumentEdit(source.snapshot, (document) =>
      refineComposerResourceUrl(
        document,
        source,
        newUrl,
        { start: placeholderStart, end: placeholderEnd },
      ));
    if (!result) {
      dismissUrl();
      return;
    }
    const next = {
      ...result.activeUrl,
      snapshot: getDocumentSnapshot(),
    };
    activeUrlRef.current = next;
    setActiveUrl(next);
    onSelectionRequest(result.selection, result.documentRevision);
  };

  const openAttachModal = (position: number) => {
    if (pendingCapsulesRef.current.length > 0) {
      onError(WAIT_FOR_PENDING_MESSAGE);
      return;
    }
    const snapshot = getDocumentSnapshot();
    if (position < 0 || position > snapshot.document.text.length) {
      return;
    }
    attachTargetRef.current = { type: "position", snapshot, position };
    setAttachModal({});
  };

  const closeAttachModal = () => {
    attachTargetRef.current = undefined;
    setAttachModal(null);
  };

  /**
   * Places the capsule for a connection the attach modal created. `knownId` is the id the modal
   * pulled with the create; when the workspace restarts under the new connection it is what the
   * capsule is placed with on the replacement session.
   */
  const attachCreated = async (
    gatekeeper: RpcStub<GatekeeperClient<any>>,
    knownId?: WorkpieceId,
  ) => {
    const target = attachTargetRef.current;
    const session = getOverseerRef.current;
    let kept = false;
    let gatekeeperId: Promise<WorkpieceId> | undefined;
    try {
      if (!target || attachTargetRef.current !== target) return;
      gatekeeperId = Promise.resolve(knownId ?? gatekeeper.getId());
      const [id, description, creationSpec] = await Promise.all([
        gatekeeperId,
        gatekeeper.describe(),
        gatekeeper.getCreationSpec(),
      ]);
      if (!target || attachTargetRef.current !== target) return;
      const vendorId = creationSpec.type === "gatekeeper" ? creationSpec.vendorId : undefined;
      closeAttachModal();
      kept = placeCapsule(target, { gatekeeperId: id, description, vendorId });
    } catch (error) {
      if (!target || attachTargetRef.current !== target) return;
      kept = await deferCapsule(
        error, target, session, gatekeeperId?.catch(() => undefined) ?? Promise.resolve(undefined));
      if (!kept) throw error;
      closeAttachModal();
    } finally {
      if (!kept) await removeUnusedGatekeeper(gatekeeper);
      gatekeeper[Symbol.dispose]();
    }
  };

  return {
    activeUrl,
    attachCreated,
    attachModalOpen: attachModal !== null,
    attachModalPrefill: attachModal?.prefill,
    closeAttachModal,
    createCapsule,
    dismissUrl,
    isCreatingResource: isCreatingResource || awaitingSession,
    openAttachModal,
    refineUrl,
    scanAt,
  };
};
