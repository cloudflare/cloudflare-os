import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useKumoToastManager } from "@cloudflare/kumo";
import type { RpcStub } from "capnweb";
import {
  getAccessConfirmationErrorCode,
  type AiChatAuthorInfo,
  type ChatMessageOptions,
  type ChatMode,
  type Overseer,
  type SlashCommandRequest,
} from "@gadgets/workshop-shared/api";
import { classifyRpcError, logRpcFailure, rpcFailureDescription } from "../../rpcErrors";
import { ChatComposer } from "../../features/chat/composer/ChatComposer";
import { newCapsuleGatekeeper } from "../../features/chat/composer/useComposerResources";
import type { ComposerProjectOption } from "../../features/chat/composer/ComposerProjectPicker";
import {
  composerDraftStorageKey,
  readComposerDraft,
  writeComposerDraft,
} from "../../features/chat/composer/draft/composerDraft";
import { useSidebarData } from "../../features/sidebar/SidebarDataProvider";
import { useAuthenticatedApi } from "../../AuthContext";
import {
  cacheModels,
  getCachedModels,
  newChatMode,
  getStoredSelectedModel,
  persistSelectedModel,
  storeChatMode,
  syncSelectedModel,
} from "../../modelSelection";
import { useDocumentTitle } from "../../useDocumentTitle";
import { useOutputFormats } from "../../components/format/useOutputFormats";

/**
 * A new chat: the composer, centred on an empty page, with the project, mode and model it starts
 * with. "No project" starts it in a workspace made for it; a project, in that workspace.
 *
 * `prompt` seeds the composer once (a gatekeeper app's `openPrompt()`), and `project` is the
 * project the picker starts on. Both live in the URL, which this page clears and updates.
 */
export const NewChatPage = ({ prompt, project }: { prompt?: string; project?: string }) => {
  useDocumentTitle("New chat");

  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi();
  // Whose remembered models to show: nobody's until the server has confirmed who is signed in.
  const userId = isCurrentUserConfirmed ? currentUser?.id : undefined;
  const navigate = useNavigate();
  const toasts = useKumoToastManager();
  const formats = useOutputFormats();
  const { model: sidebar } = useSidebarData();

  // The projects a chat can be started in, as the sidebar orders and titles them. A "use"
  // collaborator has no chats.
  const projects = [...sidebar.pinned, ...sidebar.projects]
    .filter((entry) => entry.workspace.role !== "use");
  // The URL names the destination, not the sidebar, which loads later and can stop calling a
  // workspace a project (an unpin) while the user writes.
  const projectId = project;
  const chosen = projects.find((entry) => entry.workspace.id === projectId);
  const selectedProject: ComposerProjectOption | null = projectId === undefined
    ? null
    : { id: projectId, title: chosen?.title ?? "Project" };

  // Starts on what this browser last saw, so the selector doesn't wait on the server.
  const [models, setModels] = useState<AiChatAuthorInfo[]>(() => getCachedModels(userId));
  const [selectedModel, setSelectedModel] = useState<string | null>(
    () => getStoredSelectedModel(userId, models),
  );
  const [modelsLoading, setModelsLoading] = useState(models.length === 0);
  // The mode the chat starts in: the one the user last started a chat in, until they choose
  // another, which is remembered once the chat starts.
  const [modeChoice, setModeChoice] = useState<ChatMode | null>(null);
  // A workspace made for the chat has read no restricted data; a project may have, which only its
  // own metadata says (the account's listing leaves it out). See the effect below.
  const [projectRestricted, setProjectRestricted] =
    useState<{ projectId: string; restricted: boolean }>();
  const restricted = projectId !== undefined && projectRestricted?.projectId === projectId &&
    projectRestricted.restricted;
  const mode = newChatMode(userId, restricted, modeChoice);
  // For the composer of the project it was given under only: once the project changes, the seed
  // is spent, so coming back restores the draft rather than the seed.
  const [seed, setSeed] = useState<{ text: string; nonce: number; projectId?: string } | null>(
    null,
  );
  if (seed && seed.projectId !== projectId) setSeed(null);
  const composerSeed = seed?.projectId === projectId ? seed : undefined;

  useEffect(() => {
    if (!prompt) return;
    setSeed((previous) => ({ text: prompt, nonce: (previous?.nonce ?? 0) + 1, projectId: project }));
    navigate({ to: "/", search: { project }, replace: true });
  }, [navigate, prompt, project]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([authenticatedApi.listModels(), syncSelectedModel(authenticatedApi)])
      .then(([list, syncedUserId]) => {
        if (cancelled) return;
        cacheModels(syncedUserId, list);
        setModels(list);
        setSelectedModel(getStoredSelectedModel(syncedUserId, list));
        setModelsLoading(false);
      })
      .catch((err) => {
        if (!cancelled) setModelsLoading(false);
        logRpcFailure("Failed to fetch models:", err);
        // Toast unless it's a connection error (reconnect refetches); a do-reset here already
        // survived the Worker's same-colo retry, so the user should hear about it.
        if (classifyRpcError(err) !== "connection") {
          toasts.add({ title: "Couldn't load AI models", variant: "error" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authenticatedApi]);

  const handleModelChange = useCallback((value: string | null) => {
    setSelectedModel(value);
    persistSelectedModel(authenticatedApi, userId, value);
  }, [authenticatedApi, userId]);

  // The workspace the chat will start in, opened (or, with no project, made) as soon as the
  // composer needs it, for an attachment, a connection or the send, so that navigation after
  // submit is instant. A provisional workspace is garbage if never used.
  const overseerRef = useRef<{ projectId: string | undefined; stub: RpcStub<Overseer> } | null>(
    null,
  );

  const releaseOverseer = useCallback(() => {
    overseerRef.current?.stub[Symbol.dispose]();
    overseerRef.current = null;
  }, []);

  // Each project's session lasts as long as it is the destination, however the URL changed.
  useEffect(() => () => {
    if (overseerRef.current?.projectId === projectId) releaseOverseer();
  }, [projectId, releaseOverseer]);

  const getOverseer = useCallback((): RpcStub<Overseer> => {
    let current = overseerRef.current;
    if (!current || current.projectId !== projectId) {
      releaseOverseer();
      current = {
        projectId,
        stub: projectId === undefined
          ? authenticatedApi.newWorkspace()
          : authenticatedApi.openWorkspace(projectId),
      };
      overseerRef.current = current;
    }
    return current.stub;
  }, [authenticatedApi, projectId, releaseOverseer]);

  // Each project keeps its own draft, as its slash command names a connection of that workspace.
  // A switch made here carries the draft's text along. A project's is the one its own page's
  // new-chat composer keeps (see ChatInterface), so a draft started here is there too.
  const draftKey = (destination: string | undefined) => currentUser
    ? composerDraftStorageKey(currentUser.id, destination === undefined ? "home" : `workspace:${destination}:new`)
    : undefined;

  // Opening the project up front also makes the send instant.
  useEffect(() => {
    if (projectId === undefined) return;
    let cancelled = false;
    getOverseer().getMetadata()
      .then((metadata) => {
        if (!cancelled) {
          setProjectRestricted({ projectId, restricted: metadata.containsRestrictedData === true });
        }
      })
      // A send reports what is wrong with the project.
      .catch((err) => logRpcFailure("Failed to read the project:", err));
    return () => {
      cancelled = true;
    };
  }, [projectId, getOverseer]);

  const handleProjectChange = (next: string | null) => {
    const draft = readComposerDraft(draftKey(projectId));
    const destination = draftKey(next ?? undefined);
    // Unless the destination has a draft of its own, which is kept.
    if (draft && !readComposerDraft(destination)?.text) {
      writeComposerDraft(destination, { ...draft, command: undefined });
    }
    navigate({ to: "/", search: next === null ? {} : { project: next }, replace: true });
  };

  const handleSend = useCallback(
    async (
      message: string | SlashCommandRequest,
      modelId: string | null,
      options: ChatMessageOptions,
    ) => {
      getOverseer();
      const session = overseerRef.current!;
      // The send's own reference, which a move to another project meanwhile doesn't release.
      using stub = session.stub.dup();
      const releaseSession = () => {
        if (overseerRef.current === session) releaseOverseer();
      };
      try {
        let startMode = mode;
        let id: string;
        let chat: number;
        if (projectId === undefined) {
          // Pipeline both independent calls in one batch, but settle both before releasing the stub.
          [chat, { id }] = await Promise.all([
            stub.newChat(message, modelId, startMode, options),
            stub.getMetadata(),
          ]);
        } else {
          // The project may have read restricted data since the picker last looked, or before it
          // could, and then refuses Auto: ask it first.
          const metadata = await stub.getMetadata();
          id = metadata.id;
          startMode = newChatMode(userId, metadata.containsRestrictedData === true, mode);
          chat = await stub.newChat(message, modelId, startMode, options);
        }
        // Only a choice the chat started in: a restricted project starts an Auto choice in Review.
        if (modeChoice === startMode) storeChatMode(userId, modeChoice);
        releaseSession();
        navigate({ to: "/workspace/$id", params: { id }, search: { chat } });
      } catch (err) {
        const transient = logRpcFailure("Failed to start chat:", err,
            { reportSite: "workspace.create" });
        // A retry reuses a provisional workspace while the draft holds references into it. A
        // project is reopened: what the draft added to it is still there.
        if (projectId !== undefined || (!options.attachments?.length && !options.capsules?.length)) {
          releaseSession();
        }
        if (projectId !== undefined && getAccessConfirmationErrorCode(err) !== undefined) {
          // The workspace page asks which accounts to use; this page doesn't.
          toasts.add({
            title: "Confirm your access to this project",
            description: "Open it once to choose your accounts, then send again.",
            variant: "error",
            actions: [{
              children: "Open project",
              variant: "primary",
              onClick: () => {
                void navigate({ to: "/workspace/$id", params: { id: projectId }, search: {} });
              },
            }],
          });
        } else if (!transient) {
          toasts.add({
            title: "Failed to start the chat",
            description: rpcFailureDescription(err),
            variant: "error",
          });
        }
        throw err;
      }
    },
    [getOverseer, releaseOverseer, navigate, toasts, mode, modeChoice, userId, projectId],
  );

  const createCapsuleGatekeeper = useCallback(
    (accountId: number, url: string) => newCapsuleGatekeeper(getOverseer(), accountId, url),
    [getOverseer],
  );

  return (
    <div className="flex min-h-full w-full flex-col items-center justify-center px-6 pb-[14vh] pt-10">
      <div className="w-full max-w-[720px]">
        <ChatComposer
          // Attachments and connections belong to the workspace they were added in, so another
          // project starts over on its own draft.
          key={projectId ?? ""}
          createCapsuleGatekeeper={createCapsuleGatekeeper}
          getOverseer={getOverseer}
          ownsWorkspace={projectId === undefined || (chosen !== undefined && chosen.workspace.owner === undefined)}
          onSend={handleSend}
          isAgentActive={false}
          models={models}
          selectedModel={selectedModel === null ? null : { id: selectedModel }}
          modelsLoading={modelsLoading}
          onModelChange={handleModelChange}
          project={{
            projects: projects.map((entry) => ({ id: entry.workspace.id, title: entry.title })),
            selected: selectedProject,
            onProjectChange: handleProjectChange,
          }}
          mode={{ mode, restricted, onModeChange: setModeChoice }}
          newChat
          formats={formats}
          autoFocus
          seedText={composerSeed?.text}
          seedNonce={composerSeed?.nonce}
          draftStorageKey={draftKey(projectId)}
        />
      </div>
    </div>
  );
};
