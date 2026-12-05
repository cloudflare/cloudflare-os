export type HomeBackground = (
  | { mode: "mesh" }
  | { mode: "color"; color: string }
  | { mode: "image"; image: string }
) & { showPanel?: boolean };

export const MAX_BACKGROUND_IMAGE_BYTES = 1024 * 1024;
export const DEFAULT_HOME_BACKGROUND: HomeBackground = { mode: "mesh" };
const MAX_IMAGE_URL_LENGTH = Math.ceil(MAX_BACKGROUND_IMAGE_BYTES / 3) * 4 + 64;

/** Accept only local raster data and flat colors, not remote URLs or SVG documents. */
export const parseHomeBackground = (value: unknown): HomeBackground => {
  if (!value || typeof value !== "object") return DEFAULT_HOME_BACKGROUND;
  const panel = "showPanel" in value && typeof value.showPanel === "boolean"
    ? { showPanel: value.showPanel } : {};
  if ("mode" in value && value.mode === "mesh") return { mode: "mesh", ...panel };
  if ("mode" in value && value.mode === "color" && "color" in value &&
      typeof value.color === "string" && /^#[0-9a-f]{6}$/i.test(value.color)) {
    return { mode: "color", color: value.color, ...panel };
  }
  if ("mode" in value && value.mode === "image" && "image" in value &&
      typeof value.image === "string" && value.image.length <= MAX_IMAGE_URL_LENGTH &&
      /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.image)) {
    return { mode: "image", image: value.image, ...panel };
  }
  return DEFAULT_HOME_BACKGROUND;
};

/** Legacy preferences retain their previous panel defaults. */
export const showsHomeContentPanel = (background: HomeBackground): boolean =>
  background.showPanel ?? background.mode !== "mesh";

export const homeBackgroundStorageKey = (userId: string): string =>
  `gadgets:home-background:${userId}`;

export const readHomeBackground = (userId?: string): HomeBackground => {
  if (!userId) return DEFAULT_HOME_BACKGROUND;
  try {
    return parseHomeBackground(JSON.parse(localStorage.getItem(homeBackgroundStorageKey(userId)) ?? "null"));
  } catch {
    return DEFAULT_HOME_BACKGROUND;
  }
};
