// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { RpcStub } from "capnweb";
import {
  createGatekeeperError,
  GATEKEEPER_ERROR_CODES,
  type GatekeeperClient,
  type Overseer,
} from "@gadgets/workshop-shared/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerDocument, ComposerSelection } from "./composerDocument";
import type { StoredComposerDraft } from "./draft/composerDraft";

const iconState = vi.hoisted(() => ({
  resolve: undefined as ((url: string) => void) | undefined,
}));

vi.mock("../../../components/format/formatIconImage", () => ({
  formatIconDataUrl: () => new Promise<string>((resolve) => {
    iconState.resolve = resolve;
  }),
}));

import { writeComposerDraft } from "./draft/composerDraft";
import { useComposerDraft } from "./draft/useComposerDraft";
import {
  newCapsuleGatekeeper,
  useComposerResources,
  type CreatedCapsuleGatekeeper,
} from "./useComposerResources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const description = {
  url: "https://example.com/plan",
  title: "Plan",
  snippet: "Project plan",
  suggestedBindingName: "plan",
  tsType: "Plan",
};

const resolution = {
  accountId: 3,
  vendorId: "vendor",
  resourceUrlPattern: "https://example.com/*",
};

const emptyDocument = (text: string): ComposerDocument => ({
  text,
  capsules: [],
  formats: [],
  command: null,
});

const fakeGatekeeper = (describeResource = async () => description) => {
  const dispose = vi.fn<() => void>();
  const remove = vi.fn<() => Promise<void>>(async () => {});
  return {
    dispose,
    remove,
    stub: {
      getId: async () => 7,
      describe: describeResource,
      getCreationSpec: async () => ({ type: "gatekeeper" as const, vendorId: "vendor" }),
      remove,
      [Symbol.dispose]: dispose,
    } as unknown as RpcStub<GatekeeperClient<any>>,
  };
};

// A gatekeeper the attach modal created.
const createdGatekeeper = () => {
  const dispose = vi.fn<() => void>();
  const remove = vi.fn<() => Promise<void>>(async () => {});
  return {
    dispose,
    remove,
    stub: {
      getId: async () => 7,
      describe: async () => description,
      getCreationSpec: async () => ({ type: "gatekeeper" as const, vendorId: "vendor" }),
      remove,
      [Symbol.dispose]: dispose,
    } as unknown as RpcStub<GatekeeperClient<any>>,
  };
};

// A session's overseer: `getGatekeeperById` hands back `gatekeeper`.
const sessionOverseer = (gatekeeper?: RpcStub<GatekeeperClient<any>>) => {
  const getGatekeeperById = vi.fn<(id: number) => Promise<RpcStub<GatekeeperClient<any>>>>(
    async () => {
      if (!gatekeeper) throw new Error("No such gatekeeper");
      return gatekeeper;
    });
  return {
    getGatekeeperById,
    getOverseer: () => ({ getGatekeeperById }) as unknown as RpcStub<Overseer>,
  };
};

// A call sent over a session that has died.
const lostSession = () => Promise.reject(new Error("Peer closed WebSocket"));

describe("useComposerResources", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    sessionStorage.clear();
    iconState.resolve = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderHarness = async (
    createCapsuleGatekeeper: (accountId: number, url: string) =>
      Promise<CreatedCapsuleGatekeeper | null>,
    draftOptions: { storageKey?: string; logoSlot?: string } = {},
    deferToReplacementSession = true,
  ) => {
    const onSelectionRequest = vi.fn<(
      selection: ComposerSelection,
      documentRevision: number,
      options?: { ifFocused?: boolean },
    ) => void>();
    const onConnectionCreated = vi.fn<() => void>();
    const onError = vi.fn<(title: string, description?: string, configure?: () => void) => void>();
    let controls: {
      draft: ReturnType<typeof useComposerDraft>;
      resources: ReturnType<typeof useComposerResources>;
      replaceSession: (getOverseer: () => RpcStub<Overseer>) => void;
    };
    const Harness = () => {
      const [getOverseer, setGetOverseer] = useState(() => sessionOverseer().getOverseer);
      const draft = useComposerDraft({
        storageKey: draftOptions.storageKey,
        logoSlot: draftOptions.logoSlot ?? "",
      });
      const resources = useComposerResources({
        createCapsuleGatekeeper,
        getOverseer,
        deferToReplacementSession,
        getDocumentSnapshot: draft.getDocumentSnapshot,
        commitDocumentEdit: draft.commitDocumentEdit,
        capsuleTokenText: (resource) => resource.title,
        onConnectionCreated,
        onSelectionRequest,
        onError,
      });
      controls = {
        draft,
        resources,
        replaceSession: (next) => setGetOverseer(() => next),
      };
      return null;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<Harness />));
    return {
      get controls() { return controls; },
      onConnectionCreated,
      onError,
      onSelectionRequest,
    };
  };

  it("commits and disposes a resource created from the active URL", async () => {
    const gatekeeper = fakeGatekeeper();
    const harness = await renderHarness(async () => ({ gatekeeper: gatekeeper.stub }));
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(description.url));
    });
    act(() => harness.controls.resources.scanAt(10));

    await act(async () => harness.controls.resources.createCapsule(resolution));

    expect(harness.controls.draft.document).toEqual({
      text: "Plan ",
      capsules: [{
        start: 0,
        length: 4,
        gatekeeperId: 7,
        description,
        vendorId: "vendor",
      }],
      formats: [],
      command: null,
    });
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(gatekeeper.remove).not.toHaveBeenCalled();
    expect(harness.onConnectionCreated).toHaveBeenCalledOnce();
    expect(harness.onSelectionRequest).toHaveBeenCalledWith(
      { start: 5, end: 5 },
      expect.any(Number), undefined);
  });

  it("sends the URL with its query and reports the gatekeeper's refusal", async () => {
    const link = "https://chat.google.com/room/AAQANZZTsQ8?cls=7&tab=1";
    const refusal = "Google Chat resource URLs must not include fragments or query parameters other than cls.";
    const createCapsuleGatekeeper = vi.fn<(accountId: number, url: string) =>
      Promise<CreatedCapsuleGatekeeper | null>>(async () => { throw new Error(refusal); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = await renderHarness(createCapsuleGatekeeper);
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(link));
    });
    act(() => harness.controls.resources.scanAt(10));

    await act(async () => harness.controls.resources.createCapsule(resolution));

    expect(createCapsuleGatekeeper).toHaveBeenCalledWith(3, link);
    expect(harness.onError).toHaveBeenCalledWith("Failed to add resource", refusal, expect.any(Function));
    expect(harness.controls.draft.document).toEqual(emptyDocument(link));
  });

  it("disposes but rejects a resource result after a newer edit", async () => {
    let resolveDescription!: (value: typeof description) => void;
    const gatekeeper = fakeGatekeeper(() => new Promise((resolve) => {
      resolveDescription = resolve;
    }));
    const harness = await renderHarness(async () => ({ gatekeeper: gatekeeper.stub }));
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(description.url));
    });
    act(() => harness.controls.resources.scanAt(10));
    const creation = harness.controls.resources.createCapsule(resolution);
    await act(async () => Promise.resolve());

    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument("new prompt"));
    });
    await act(async () => {
      resolveDescription(description);
      await creation;
    });

    expect(harness.controls.draft.document).toEqual(emptyDocument("new prompt"));
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(gatekeeper.remove).toHaveBeenCalledOnce();
    expect(harness.onConnectionCreated).not.toHaveBeenCalled();
    expect(harness.onSelectionRequest).not.toHaveBeenCalled();
    expect(harness.onError).toHaveBeenCalledWith(
      "The prompt changed before the resource could be added",
    );
    expect(harness.onError.mock.calls[0][2]).toBeUndefined();
  });

  it("commits an accepted resource after the caret leaves its URL", async () => {
    let resolveDescription!: (value: typeof description) => void;
    const gatekeeper = fakeGatekeeper(() => new Promise((resolve) => {
      resolveDescription = resolve;
    }));
    const harness = await renderHarness(async () => ({ gatekeeper: gatekeeper.stub }));
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(`See ${description.url}`));
    });
    act(() => harness.controls.resources.scanAt(10));
    const creation = harness.controls.resources.createCapsule(resolution);
    await act(async () => Promise.resolve());

    act(() => harness.controls.resources.scanAt(0));
    await act(async () => {
      resolveDescription(description);
      await creation;
    });

    expect(harness.controls.draft.document.text).toBe("See Plan ");
    expect(harness.controls.draft.document.capsules).toHaveLength(1);
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(gatekeeper.remove).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("commits a resource after async decoration shifts its URL", async () => {
    const storedDraft: StoredComposerDraft = {
      version: 1,
      text: `Document ${description.url}`,
      formats: [{ position: 0, length: 8, noun: "Document", icon: "fileText" }],
    };
    writeComposerDraft("draft:user-a", storedDraft);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    let resolveDescription!: (value: typeof description) => void;
    const gatekeeper = fakeGatekeeper(() => new Promise((resolve) => {
      resolveDescription = resolve;
    }));
    const harness = await renderHarness(
      async () => ({ gatekeeper: gatekeeper.stub }),
      { storageKey: "draft:user-a", logoSlot: "[icon]" },
    );
    act(() => harness.controls.resources.scanAt(15));
    const creation = harness.controls.resources.createCapsule(resolution);
    await act(async () => Promise.resolve());

    await act(async () => {
      iconState.resolve!("data:image/svg+xml,icon");
      await Promise.resolve();
    });
    await act(async () => {
      resolveDescription(description);
      await creation;
    });

    expect(harness.controls.draft.document.text).toBe("[icon]Document Plan ");
    expect(harness.controls.draft.document.capsules).toHaveLength(1);
    expect(gatekeeper.remove).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("rejects a resource result after explicit dismissal", async () => {
    let resolveDescription!: (value: typeof description) => void;
    const gatekeeper = fakeGatekeeper(() => new Promise((resolve) => {
      resolveDescription = resolve;
    }));
    const harness = await renderHarness(async () => ({ gatekeeper: gatekeeper.stub }));
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(description.url));
    });
    act(() => harness.controls.resources.scanAt(10));
    const creation = harness.controls.resources.createCapsule(resolution);
    await act(async () => Promise.resolve());
    expect(harness.controls.resources.isCreatingResource).toBe(true);

    act(() => harness.controls.resources.dismissUrl());
    expect(harness.controls.resources.isCreatingResource).toBe(false);
    await act(async () => {
      resolveDescription(description);
      await creation;
    });

    expect(harness.controls.draft.document).toEqual(emptyDocument(description.url));
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(gatekeeper.remove).toHaveBeenCalledOnce();
    expect(harness.onSelectionRequest).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("attaches a modal resource after async decoration shifts its position", async () => {
    const storedDraft: StoredComposerDraft = {
      version: 1,
      text: "Document notes",
      formats: [{ position: 0, length: 8, noun: "Document", icon: "fileText" }],
    };
    writeComposerDraft("draft:user-a", storedDraft);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    let resolveId!: (value: number) => void;
    const dispose = vi.fn<() => void>();
    const remove = vi.fn<() => Promise<void>>(async () => {});
    const gatekeeper = {
      getId: () => new Promise<number>((resolve) => { resolveId = resolve; }),
      describe: async () => description,
      getCreationSpec: async () => ({ type: "gatekeeper" as const, vendorId: "vendor" }),
      remove,
      [Symbol.dispose]: dispose,
    } as unknown as RpcStub<GatekeeperClient<any>>;
    const harness = await renderHarness(
      async () => null,
      { storageKey: "draft:user-a", logoSlot: "[icon]" },
    );
    act(() => harness.controls.resources.openAttachModal(storedDraft.text.length));
    const creation = harness.controls.resources.attachCreated(gatekeeper);

    await act(async () => {
      iconState.resolve!("data:image/svg+xml,icon");
      await Promise.resolve();
    });
    await act(async () => {
      resolveId(7);
      await creation;
    });

    expect(harness.controls.draft.document.text).toBe("[icon]Document notes Plan ");
    expect(harness.controls.draft.document.capsules).toHaveLength(1);
    expect(remove).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    expect(harness.onConnectionCreated).toHaveBeenCalledOnce();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("suppresses a metadata failure after the attach modal is canceled", async () => {
    let rejectMetadata!: (reason: Error) => void;
    const dispose = vi.fn<() => void>();
    const remove = vi.fn<() => Promise<void>>(async () => {});
    const gatekeeper = {
      getId: () => new Promise<number>((_resolve, reject) => {
        rejectMetadata = reject;
      }),
      describe: async () => description,
      getCreationSpec: async () => ({ type: "gatekeeper" as const, vendorId: "vendor" }),
      remove,
      [Symbol.dispose]: dispose,
    } as unknown as RpcStub<GatekeeperClient<any>>;
    const harness = await renderHarness(async () => null);
    act(() => harness.controls.resources.openAttachModal(0));
    const creation = harness.controls.resources.attachCreated(gatekeeper);

    act(() => harness.controls.resources.closeAttachModal());
    await act(async () => {
      rejectMetadata(new Error("metadata failed"));
      await creation;
    });

    expect(dispose).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
    expect(harness.onConnectionCreated).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  const failPaste = async (
    createCapsuleGatekeeper: () => Promise<CreatedCapsuleGatekeeper | null>,
  ) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = await renderHarness(createCapsuleGatekeeper);
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(`See ${description.url}`));
    });
    act(() => harness.controls.resources.scanAt(10));
    await act(async () => harness.controls.resources.createCapsule(resolution));
    consoleError.mockRestore();
    expect(harness.onError).toHaveBeenCalledOnce();
    const [title, detail, configure] = harness.onError.mock.calls[0];
    return { harness, title, detail, configure };
  };

  it("reports the server's own reason a pasted URL could not be connected", async () => {
    const reason = "This is an Office file. Connect it again to make a Google copy.";
    const { title, detail, configure } = await failPaste(async () => {
      throw new Error(reason);
    });

    expect(title).toBe("Failed to add resource");
    expect(detail).toBe(reason);
    expect(configure).toBeTypeOf("function");
  });

  it("keeps a generic message for a transport failure", async () => {
    const { title, detail, configure } = await failPaste(async () => {
      throw new Error("Peer closed WebSocket");
    });

    expect(title).toBe("Failed to add resource");
    expect(detail).toBeUndefined();
    expect(configure).toBeTypeOf("function");
  });

  it("offers to configure a URL whose connection was not created", async () => {
    const { title, detail, configure } = await failPaste(async () => null);

    expect(title).toBe("Failed to create resource connection");
    expect(detail).toBeUndefined();
    expect(configure).toBeTypeOf("function");
  });

  it("opens the attach modal on a failed URL and replaces it with the modal's capsule", async () => {
    const { harness, configure } = await failPaste(async () => {
      throw new Error("Not a Google Sheet");
    });
    expect(harness.controls.resources.attachModalOpen).toBe(false);

    act(() => configure!());

    expect(harness.controls.resources.attachModalOpen).toBe(true);
    expect(harness.controls.resources.attachModalPrefill).toEqual({
      url: description.url,
      resolution,
    });
    expect(harness.controls.resources.activeUrl).toBeNull();

    const gatekeeper = createdGatekeeper();
    await act(async () => harness.controls.resources.attachCreated(gatekeeper.stub));

    expect(harness.controls.draft.document).toEqual({
      text: "See Plan ",
      capsules: [{
        start: 4,
        length: 4,
        gatekeeperId: 7,
        description,
        vendorId: "vendor",
      }],
      formats: [],
      command: null,
    });
    expect(harness.controls.resources.attachModalOpen).toBe(false);
    expect(harness.controls.resources.attachModalPrefill).toBeUndefined();
    expect(gatekeeper.remove).not.toHaveBeenCalled();
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(harness.onConnectionCreated).toHaveBeenCalledOnce();
    expect(harness.onSelectionRequest).toHaveBeenCalledWith(
      { start: 9, end: 9 },
      expect.any(Number), undefined);
    expect(harness.onError).toHaveBeenCalledOnce();
  });

  it("replaces the failed URL after the prompt was edited elsewhere", async () => {
    const { harness, configure } = await failPaste(async () => null);
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(
        emptyDocument(`Please see ${description.url} today`),
      );
    });

    act(() => configure!());
    await act(async () => harness.controls.resources.attachCreated(createdGatekeeper().stub));

    expect(harness.controls.draft.document.text).toBe("Please see Plan today");
    expect(harness.controls.draft.document.capsules).toEqual([
      expect.objectContaining({ start: 11, length: 4, gatekeeperId: 7 }),
    ]);
  });

  it("replaces the first remaining copy of the failed URL wherever edits moved it", async () => {
    const { harness, configure } = await failPaste(async () => null);
    const other = "https://other.example.com/x";
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(
        emptyDocument(`Compare ${other} with ${description.url} and ${description.url}`),
      );
    });

    act(() => configure!());
    await act(async () => harness.controls.resources.attachCreated(createdGatekeeper().stub));

    expect(harness.controls.draft.document.text)
      .toBe(`Compare ${other} with Plan and ${description.url}`);
    expect(harness.controls.draft.document.capsules).toEqual([
      expect.objectContaining({ start: 14 + other.length, length: 4, gatekeeperId: 7 }),
    ]);
    expect(harness.onError).toHaveBeenCalledOnce();
  });

  it("does not open the modal once the failed URL is gone", async () => {
    const { harness, configure } = await failPaste(async () => null);
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument("See nothing"));
    });

    act(() => configure!());

    expect(harness.controls.resources.attachModalOpen).toBe(false);
    expect(harness.onError).toHaveBeenLastCalledWith(
      "The prompt changed before the resource could be added",
    );
  });

  it("removes the modal's connection when the URL changed while the modal was open", async () => {
    const { harness, configure } = await failPaste(async () => null);
    act(() => configure!());
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument("See nothing"));
    });

    const gatekeeper = createdGatekeeper();
    await act(async () => harness.controls.resources.attachCreated(gatekeeper.stub));

    expect(harness.controls.draft.document).toEqual(emptyDocument("See nothing"));
    expect(gatekeeper.remove).toHaveBeenCalledOnce();
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(harness.onConnectionCreated).not.toHaveBeenCalled();
    expect(harness.onError).toHaveBeenLastCalledWith(
      "The prompt changed before the resource could be added",
    );
  });

  it("opens the add-menu modal without a prefill", async () => {
    const harness = await renderHarness(async () => null);
    act(() => harness.controls.resources.openAttachModal(0));

    expect(harness.controls.resources.attachModalOpen).toBe(true);
    expect(harness.controls.resources.attachModalPrefill).toBeUndefined();
  });
  // The old session dies before anything sent after the create is answered: the id has to come
  // back with the create itself.
  const pasteOnDyingSession = async (deferToReplacementSession = true) => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const dying = {
      remove: vi.fn<() => Promise<void>>(lostSession),
      dispose: vi.fn<() => void>(),
    };
    const stub = {
      getId: lostSession,
      describe: lostSession,
      getCreationSpec: lostSession,
      remove: dying.remove,
      [Symbol.dispose]: dying.dispose,
    } as unknown as RpcStub<GatekeeperClient<any>>;
    const harness = await renderHarness(
      async () => ({ gatekeeper: stub, id: 7 }), {}, deferToReplacementSession);
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(`See ${description.url}`));
    });
    act(() => harness.controls.resources.scanAt(10));
    await act(async () => harness.controls.resources.createCapsule(resolution));
    return { harness, dying };
  };

  // A capsule from the attach modal waits for the replacement session, with a URL in the prompt.
  const modalCapsuleWaitsBesideUrl = async (
    createCapsuleGatekeeper: () => Promise<CreatedCapsuleGatekeeper | null> = async () => null,
  ) => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = await renderHarness(createCapsuleGatekeeper);
    act(() => {
      harness.controls.draft.recordEdit();
      harness.controls.draft.replaceDocument(emptyDocument(`See ${description.url}`));
    });
    act(() => harness.controls.resources.scanAt(10));
    return {
      harness,
      wait: async () => {
        act(() => harness.controls.resources.openAttachModal(0));
        const dying = fakeGatekeeper(async () => { throw new Error("Peer closed WebSocket"); });
        await act(async () => harness.controls.resources.attachCreated(dying.stub, 7));
      },
    };
  };

  // Adding a connection restarts the workspace while a "build" collaborator is live, the creator's
  // own session included, so what follows the create can fail over the dying session.
  describe("when the workspace restarts under the new connection", () => {
    const restartFailures: [string, () => Error][] = [
      ["the restart refusal", () => createGatekeeperError(GATEKEEPER_ERROR_CODES.pendingRestart)],
      ["the lost session", () => new Error("Peer closed WebSocket: 3000 RPC session was shut down by disposing the main stub")],
    ];

    it.each(restartFailures)("places the modal's capsule on the replacement session after %s", async (_name, failure) => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const harness = await renderHarness(async () => null);
      act(() => harness.controls.resources.openAttachModal(0));
      const dying = fakeGatekeeper(async () => { throw failure(); });

      await act(async () => harness.controls.resources.attachCreated(dying.stub, 7));

      expect(harness.controls.resources.attachModalOpen).toBe(false);
      expect(harness.controls.draft.document.capsules).toEqual([]);
      expect(dying.remove).not.toHaveBeenCalled();
      expect(dying.dispose).toHaveBeenCalledOnce();
      expect(harness.onError).not.toHaveBeenCalled();

      const replacement = createdGatekeeper();
      const session = sessionOverseer(replacement.stub);
      await act(async () => harness.controls.replaceSession(session.getOverseer));

      expect(session.getGatekeeperById).toHaveBeenCalledWith(7);
      expect(harness.controls.draft.document.text).toBe("Plan ");
      expect(harness.controls.draft.document.capsules).toEqual([
        expect.objectContaining({ start: 0, length: 4, gatekeeperId: 7, vendorId: "vendor" }),
      ]);
      expect(replacement.remove).not.toHaveBeenCalled();
      expect(replacement.dispose).toHaveBeenCalledOnce();
      expect(harness.onConnectionCreated).toHaveBeenCalledOnce();
      expect(harness.onError).not.toHaveBeenCalled();
    });

    it("places a pasted URL's capsule on the replacement session with the id the create returned", async () => {
      const { harness, dying } = await pasteOnDyingSession();

      expect(harness.onError).not.toHaveBeenCalled();
      expect(harness.controls.resources.activeUrl).toBeNull();
      expect(dying.remove).not.toHaveBeenCalled();
      expect(dying.dispose).toHaveBeenCalledOnce();
      // Send stays blocked while the capsule waits, so the raw URL is not sent instead.
      expect(harness.controls.resources.isCreatingResource).toBe(true);

      const replacement = createdGatekeeper();
      const session = sessionOverseer(replacement.stub);
      await act(async () => harness.controls.replaceSession(session.getOverseer));

      expect(session.getGatekeeperById).toHaveBeenCalledWith(7);
      expect(harness.controls.draft.document.text).toBe("See Plan ");
      expect(harness.controls.draft.document.capsules).toEqual([
        expect.objectContaining({ start: 4, length: 4, gatekeeperId: 7 }),
      ]);
      expect(harness.controls.resources.isCreatingResource).toBe(false);
      expect(harness.onConnectionCreated).toHaveBeenCalledOnce();
      // The user may be typing elsewhere by now: the caret moves only if the composer has focus.
      expect(harness.onSelectionRequest).toHaveBeenCalledWith(
        { start: 9, end: 9 }, expect.any(Number), { ifFocused: true });
    });

    it("offers no picker on the URL whose capsule is waiting", async () => {
      const { harness } = await pasteOnDyingSession();

      act(() => harness.controls.resources.scanAt(12));

      expect(harness.controls.resources.activeUrl).toBeNull();
    });

    it("holds Send while the modal's capsule waits for the replacement session", async () => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const harness = await renderHarness(async () => null);
      act(() => harness.controls.resources.openAttachModal(0));
      const dying = fakeGatekeeper(async () => { throw new Error("Peer closed WebSocket"); });

      await act(async () => harness.controls.resources.attachCreated(dying.stub, 7));
      expect(harness.controls.resources.isCreatingResource).toBe(true);

      await act(async () =>
        harness.controls.replaceSession(sessionOverseer(createdGatekeeper().stub).getOverseer));

      expect(harness.controls.draft.document.capsules).toEqual([
        expect.objectContaining({ gatekeeperId: 7 }),
      ]);
      expect(harness.controls.resources.isCreatingResource).toBe(false);
    });

    // As before this change: the removal goes over the lost session too, so it is only attempted,
    // and its failure logged.
    it("reports the failure and tries to remove the connection where no session replaces the lost one", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const { harness, dying } = await pasteOnDyingSession(false);

      expect(harness.onError).toHaveBeenCalledWith(
        "Failed to add resource", undefined, expect.any(Function));
      expect(dying.remove).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith(
        "Failed to remove unused resource connection:", expect.any(Error));
      expect(harness.controls.resources.isCreatingResource).toBe(false);
    });

    it("starts no other setup while a capsule waits", async () => {
      const { harness } = await pasteOnDyingSession();
      act(() => {
        harness.controls.draft.recordEdit();
        harness.controls.draft.replaceDocument(
          emptyDocument(`See ${description.url} and https://example.com/other`));
      });

      act(() => harness.controls.resources.scanAt(40));
      expect(harness.controls.resources.activeUrl).toBeNull();
      act(() => harness.controls.resources.openAttachModal(0));
      expect(harness.controls.resources.attachModalOpen).toBe(false);
      expect(harness.onError).toHaveBeenCalledWith(
        "Please wait for the resource connection to finish");

      await act(async () =>
        harness.controls.replaceSession(sessionOverseer(createdGatekeeper().stub).getOverseer));
      act(() => harness.controls.resources.openAttachModal(0));
      expect(harness.controls.resources.attachModalOpen).toBe(true);
    });

    it("closes a picker left open when a capsule starts waiting", async () => {
      const createCapsuleGatekeeper = vi.fn<() => Promise<CreatedCapsuleGatekeeper | null>>(
        async () => null);
      const { harness, wait } = await modalCapsuleWaitsBesideUrl(createCapsuleGatekeeper);
      expect(harness.controls.resources.activeUrl).not.toBeNull();

      await wait();
      expect(harness.controls.resources.activeUrl).toBeNull();
      // Its picker, still on screen until the next render, has no URL left to connect.
      await act(async () => harness.controls.resources.createCapsule(resolution));

      expect(createCapsuleGatekeeper).not.toHaveBeenCalled();
    });

    it("offers Configure again when it is refused while a capsule waits", async () => {
      const { harness, wait } = await modalCapsuleWaitsBesideUrl();
      await act(async () => harness.controls.resources.createCapsule(resolution));
      const configure = harness.onError.mock.calls[0][2]!;
      await wait();

      act(() => configure());
      const [title, , configureAgain] = harness.onError.mock.calls.at(-1)!;
      expect(title).toBe("Please wait for the resource connection to finish");
      expect(harness.controls.resources.attachModalOpen).toBe(false);

      await act(async () =>
        harness.controls.replaceSession(sessionOverseer(createdGatekeeper().stub).getOverseer));
      act(() => configureAgain!());
      expect(harness.controls.resources.attachModalOpen).toBe(true);
      expect(harness.controls.resources.attachModalPrefill?.url).toBe(description.url);
    });

    it("offers the picker again at the same caret once a failed capsule settles", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { harness } = await pasteOnDyingSession();
      act(() => harness.controls.resources.scanAt(12));
      expect(harness.controls.resources.activeUrl).toBeNull();

      await act(async () => harness.controls.replaceSession(sessionOverseer().getOverseer));
      expect(harness.onError).toHaveBeenCalledWith("Failed to add resource", "No such gatekeeper");

      act(() => harness.controls.resources.scanAt(12));
      expect(harness.controls.resources.activeUrl).toEqual(
        expect.objectContaining({ text: description.url }));
    });

    it("unblocks Send when the replacement session cannot place the capsule", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { harness } = await pasteOnDyingSession();

      await act(async () => harness.controls.replaceSession(sessionOverseer().getOverseer));

      expect(harness.onError).toHaveBeenCalledWith("Failed to add resource", "No such gatekeeper");
      expect(harness.controls.resources.isCreatingResource).toBe(false);
    });

    it("tries the next session when a reopen fails before it recovers", async () => {
      const { harness } = await pasteOnDyingSession();
      const reset = new Error("Durable Object reset because its code was updated.");
      const failedReopen = vi.fn<(id: number) => Promise<never>>(async () => { throw reset; });

      await act(async () => harness.controls.replaceSession(
        () => ({ getGatekeeperById: failedReopen }) as unknown as RpcStub<Overseer>));

      expect(failedReopen).toHaveBeenCalledWith(7);
      expect(harness.onError).not.toHaveBeenCalled();
      expect(harness.controls.resources.isCreatingResource).toBe(true);

      const replacement = createdGatekeeper();
      await act(async () =>
        harness.controls.replaceSession(sessionOverseer(replacement.stub).getOverseer));

      expect(harness.controls.draft.document.capsules).toEqual([
        expect.objectContaining({ gatekeeperId: 7 }),
      ]);
      expect(harness.controls.resources.isCreatingResource).toBe(false);
      expect(harness.onError).not.toHaveBeenCalled();
    });

    it("reports a reset from the connection's vendor rather than waiting for a session", async () => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const harness = await renderHarness(async () => null);
      act(() => harness.controls.resources.openAttachModal(0));
      const dying = fakeGatekeeper(async () => { throw new Error("Peer closed WebSocket"); });
      await act(async () => harness.controls.resources.attachCreated(dying.stub, 7));

      const vendorReset = fakeGatekeeper(async () => {
        throw new Error("Durable Object reset because its code was updated.");
      });
      await act(async () =>
        harness.controls.replaceSession(sessionOverseer(vendorReset.stub).getOverseer));

      expect(harness.onError).toHaveBeenCalledWith("Failed to add resource", undefined);
      expect(vendorReset.remove).toHaveBeenCalledOnce();
      expect(vendorReset.dispose).toHaveBeenCalledOnce();
      const later = sessionOverseer(createdGatekeeper().stub);
      await act(async () => harness.controls.replaceSession(later.getOverseer));
      expect(later.getGatekeeperById).not.toHaveBeenCalled();
    });

    it("finishes at once when the session was replaced before the failure arrived", async () => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const harness = await renderHarness(async () => null);
      act(() => harness.controls.resources.openAttachModal(0));
      let fail!: () => void;
      const dying = fakeGatekeeper(() => new Promise((_resolve, reject) => {
        fail = () => reject(new Error("Peer closed WebSocket"));
      }));
      const creation = harness.controls.resources.attachCreated(dying.stub, 7);
      const replacement = createdGatekeeper();
      await act(async () =>
        harness.controls.replaceSession(sessionOverseer(replacement.stub).getOverseer));

      await act(async () => {
        fail();
        await creation;
      });

      expect(harness.controls.draft.document.capsules).toEqual([
        expect.objectContaining({ gatekeeperId: 7 }),
      ]);
      expect(dying.remove).not.toHaveBeenCalled();
    });

    it("removes the connection and reports a failure the new session does not cure", async () => {
      const harness = await renderHarness(async () => null);
      act(() => harness.controls.resources.openAttachModal(0));
      const refused = fakeGatekeeper(async () => { throw new Error("The vendor refused"); });

      await expect(act(async () => harness.controls.resources.attachCreated(refused.stub, 7)))
        .rejects.toThrow("The vendor refused");

      expect(refused.remove).toHaveBeenCalledOnce();
      const session = sessionOverseer(createdGatekeeper().stub);
      await act(async () => harness.controls.replaceSession(session.getOverseer));
      expect(session.getGatekeeperById).not.toHaveBeenCalled();
      expect(harness.controls.draft.document.capsules).toEqual([]);
    });

    it("reports a capsule the replacement session cannot place, and keeps the connection", async () => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const harness = await renderHarness(async () => null);
      act(() => harness.controls.resources.openAttachModal(0));
      const dying = fakeGatekeeper(async () => { throw new Error("Peer closed WebSocket"); });
      await act(async () => harness.controls.resources.attachCreated(dying.stub, 7));

      await act(async () => harness.controls.replaceSession(sessionOverseer().getOverseer));

      expect(harness.onError).toHaveBeenCalledWith("Failed to add resource", "No such gatekeeper");
      expect(dying.remove).not.toHaveBeenCalled();
      expect(harness.controls.draft.document.capsules).toEqual([]);
    });
  });
});

// An overseer whose newGatekeeper() answers like a capnweb RpcPromise: getId() is pipelined on
// the pending creation, not sent after it resolves.
const overseerCreating = (gatekeeper: RpcStub<GatekeeperClient<any>> | null) => {
  const getId = vi.fn<() => Promise<number>>(() =>
    gatekeeper ? Promise.resolve(7) : Promise.reject(new Error("null has no getId")));
  const newGatekeeper = vi.fn<(accountId: number, url: string) => unknown>(() =>
    Object.assign(Promise.resolve(gatekeeper), { getId }));
  return { getId, newGatekeeper, overseer: { newGatekeeper } as unknown as RpcStub<Overseer> };
};

describe("newCapsuleGatekeeper", () => {
  it("pulls the id with the creation", async () => {
    const gatekeeper = createdGatekeeper();
    const { getId, newGatekeeper, overseer } = overseerCreating(gatekeeper.stub);

    await expect(newCapsuleGatekeeper(overseer, 3, description.url))
      .resolves.toEqual({ gatekeeper: gatekeeper.stub, id: 7 });
    expect(newGatekeeper).toHaveBeenCalledWith(3, description.url);
    expect(getId).toHaveBeenCalledOnce();
  });

  it("is null when no connection was created", async () => {
    const { overseer } = overseerCreating(null);

    await expect(newCapsuleGatekeeper(overseer, 3, description.url)).resolves.toBeNull();
  });
});
