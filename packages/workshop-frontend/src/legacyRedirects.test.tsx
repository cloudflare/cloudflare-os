// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FOCUS_ANCHOR_LENGTH } from "@gadgets/workshop-shared/api";
import { Route as GadgetRouteImport } from "./routes/gadget.$id";
import { Route as WorkspaceRouteImport } from "./routes/workspace.$id";
import { rememberWorkspaceUrlId } from "./workspaceUrlIds";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom doesn't implement scrolling; the router's hash scroll restoration calls it on mount.
window.scrollTo = () => {};

const URL_ID = "0123456789abcdef0123456789abcdef";

// Exercises the real route module (routes/gadget.$id.tsx) against a stub /workspace/$id target,
// the same way routeTree.gen.ts wires it into the app's router. Its component is stubbed to
// avoid rendering the heavyweight editor; only which page an address lands on is under test.
// `realWorkspace` wires in routes/workspace.$id.tsx the same way, for how it writes its address.
function makeRouter(initialEntry: string, realWorkspace = false) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const workspaceRoute = realWorkspace
    ? WorkspaceRouteImport.update({
      id: "/workspace/$id",
      path: "/workspace/$id",
      getParentRoute: () => rootRoute,
      component: () => null,
    } as never)
    : createRoute({
      getParentRoute: () => rootRoute,
      path: "/workspace/$id",
      component: () => null,
    });
  const gadgetRoute = GadgetRouteImport.update({
    id: "/gadget/$id",
    path: "/gadget/$id",
    getParentRoute: () => rootRoute,
    component: () => null,
  } as never);
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  return createRouter({
    history,
    routeTree: rootRoute.addChildren([workspaceRoute, gadgetRoute]),
  });
}

describe("/gadget/ and /workspace/ addresses", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
  });

  async function renderAt(initialEntry: string, realWorkspace = false) {
    const router = makeRouter(initialEntry, realWorkspace);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<RouterProvider router={router} />));
    return router;
  }

  it("redirects a legacy /gadget/$id to /workspace/$id preserving search and hash", async () => {
    const router = await renderAt("/gadget/my-workspace?chat=5&other=thing#share=abc123");

    expect(router.state.location.pathname).toBe("/workspace/my-workspace");
    expect(router.state.location.search).toEqual({ chat: 5, other: "thing" });
    expect(router.state.location.hash).toBe("share=abc123");
    // The redirect replaces the legacy entry, so Back doesn't bounce off it.
    expect(router.history.length).toBe(1);
  });

  it("redirects a bare legacy /gadget/$id without search or hash", async () => {
    const router = await renderAt("/gadget/my-workspace");

    expect(router.state.location.pathname).toBe("/workspace/my-workspace");
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.hash).toBe("");
  });

  it("stays on a link to one gadget, which its link id alone names", async () => {
    const router = await renderAt(`/gadget/${URL_ID}?at=x#share=k3y`);

    expect(router.state.location.pathname).toBe(`/gadget/${URL_ID}`);
    expect(router.state.location.hash).toBe("share=k3y");
    expect(router.state.matches.at(-1)?.params).toMatchObject({ urlId: URL_ID });
  });

  it("reads a link's spot only as a string within bounds", async () => {
    const spotOf = (router: AnyRouter) => {
      const search: object = router.state.matches.at(-1)?.search ?? {};
      return "at" in search ? search.at : undefined;
    };
    expect(spotOf(await renderAt(`/gadget/${URL_ID}?at=x`))).toBe("x");
    expect(spotOf(await renderAt(`/gadget/${URL_ID}?at=42`))).toBeUndefined();
    expect(spotOf(await renderAt(`/gadget/${URL_ID}?at=${"a".repeat(MAX_FOCUS_ANCHOR_LENGTH + 1)}`)))
      .toBeUndefined();
  });

  it("writes a workspace's address with its url id once known, whichever name it was given", async () => {
    const id = "a".repeat(64), urlId = "b".repeat(32);
    const router = await renderAt(`/workspace/${id}?chat=5&w=0#fullscreen`, true);
    // Not known yet: the address is left as it was opened.
    expect(router.state.location.pathname).toBe(`/workspace/${id}`);

    // A session says the url id; the page already open is rewritten in place, as the editor does.
    rememberWorkspaceUrlId(id, urlId);
    await act(async () => router.navigate({ to: ".", search: true, hash: true, replace: true }));
    expect(router.state.location.pathname).toBe(`/workspace/${urlId}`);
    expect(router.state.location.search).toEqual({ chat: 5, w: 0 });
    expect(router.state.location.hash).toBe("fullscreen");
    expect(router.history.length).toBe(1);

    // Every later navigation to it by its id is written with the url id too.
    await act(async () => router.navigate({ to: "/workspace/$id", params: { id }, search: { chat: 7 } }));
    expect(router.state.location.pathname).toBe(`/workspace/${urlId}`);
    expect(router.state.location.search).toEqual({ chat: 7 });
  });

  it("sends a legacy /gadget/ address of a workspace with a known url id to that", async () => {
    const id = "c".repeat(64), urlId = "d".repeat(32);
    rememberWorkspaceUrlId(id, urlId);
    const router = await renderAt(`/gadget/${id}?chat=5`, true);
    expect(router.state.location.pathname).toBe(`/workspace/${urlId}`);
    expect(router.state.location.search).toEqual({ chat: 5 });
  });
});
