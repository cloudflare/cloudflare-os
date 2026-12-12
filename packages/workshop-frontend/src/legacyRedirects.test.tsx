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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom doesn't implement scrolling; the router's hash scroll restoration calls it on mount.
window.scrollTo = () => {};

const URL_ID = "0123456789abcdef0123456789abcdef";

// Exercises the real route module (routes/gadget.$id.tsx) against a stub /workspace/$id target,
// the same way routeTree.gen.ts wires it into the app's router. Its component is stubbed to
// avoid rendering the heavyweight editor; only which page an address lands on is under test.
function makeRouter(initialEntry: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const workspaceRoute = createRoute({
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

describe("/gadget/ addresses", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
  });

  async function renderAt(initialEntry: string) {
    const router = makeRouter(initialEntry);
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

  it("stays on a link to one gadget, splitting off its link id", async () => {
    const router = await renderAt(`/gadget/ws1-${URL_ID}?at=x#share=k3y`);

    expect(router.state.location.pathname).toBe(`/gadget/ws1-${URL_ID}`);
    expect(router.state.location.hash).toBe("share=k3y");
    expect(router.state.matches.at(-1)?.params).toEqual({ id: "ws1", urlId: URL_ID });
  });

  it("reads a link's spot only as a string within bounds", async () => {
    const spotOf = (router: AnyRouter) => {
      const search: object = router.state.matches.at(-1)?.search ?? {};
      return "at" in search ? search.at : undefined;
    };
    expect(spotOf(await renderAt(`/gadget/ws1-${URL_ID}?at=x`))).toBe("x");
    expect(spotOf(await renderAt(`/gadget/ws1-${URL_ID}?at=42`))).toBeUndefined();
    expect(spotOf(await renderAt(`/gadget/ws1-${URL_ID}?at=${"a".repeat(MAX_FOCUS_ANCHOR_LENGTH + 1)}`)))
      .toBeUndefined();
  });
});
