// The names the Workshop draws a workspace's or a gadget's look as. Not part of the RPC interface,
// where a look is only names (`WorkspaceLook`, `GadgetLook` in `api.ts`): a client draws the names
// it knows and the first for any other, so a picture is added here without changing the API.

/**
 * The colours a workspace's or a gadget's icon may be drawn in, in the order they are offered in.
 * The first, the page's opposite, is the one an icon is in until another is chosen. Only keys: the
 * colours themselves live in the frontend.
 */
export const ICON_COLORS = ["contrast", "red", "orange", "green", "teal", "blue", "purple",
    "pink"] as const;

/** One of `ICON_COLORS`. */
export type IconColor = typeof ICON_COLORS[number];

/**
 * The shapes a workspace's icon may be drawn as, in the order they are offered in. The folder is
 * first: it is the one until another is chosen.
 */
export const WORKSPACE_ICON_SHAPES = ["folder", "briefcase", "notepad", "stack", "window", "house",
    "building", "rocket", "cloud", "cone", "bulb", "robot"] as const;

/** One of `WORKSPACE_ICON_SHAPES`. */
export type WorkspaceIconShape = typeof WORKSPACE_ICON_SHAPES[number];

/**
 * The pictures a gadget's icon may be drawn as, each named for what it shows, in the order they
 * are offered in, and which the agent that creates a gadget picks from. The app window is first:
 * a gadget with none chosen is drawn as its format's own picture (a document, a board, …), or else
 * as the app window.
 */
export const GADGET_ICONS = [
  "app", "document", "spreadsheet", "slides", "notebook", "checklist", "kanban", "gantt", "calendar", "timer",
  "gauge", "chart", "pulse", "target", "database", "flow", "form", "code", "bug", "search",
  "calculator", "wallet", "receipt", "bag", "package", "people", "chat", "mail", "bell", "lock",
  "book", "cap", "flask", "pencil", "palette", "image", "video", "music", "mic", "sparkle",
  "gamepad", "trophy", "star", "heart", "food", "dumbbell", "plant", "plane", "map", "globe",
] as const;

/** One of `GADGET_ICONS`. */
export type GadgetIcon = typeof GADGET_ICONS[number];
