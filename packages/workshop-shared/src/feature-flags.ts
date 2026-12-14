type UiFeatureFlagDefinition = {
  key: string;
  dev: boolean;
  default: boolean;
};

/** UI feature flags resolved by `workshop-backend` for `workshop-frontend` and `workshop-frontend-experimental`. */
export const UI_FEATURE_FLAGS = [
  // Who may choose the new Workshop UI (`workshop-frontend-experimental`) over `workshop-frontend`, which they then
  // get by `UI_VARIANT_COOKIE`.
  { key: "workshop-frontend-experimental", dev: false, default: false },
  // A per-user rollout or kill switch of the feedback report UI (Report feedback, Feedback and the
  // admins' Reports), under the deployment's FEEDBACK_REPORTS switch: it hides that UI, and turns
  // on nothing the switch has off. The server never reads it.
  { key: "feedback-reports", dev: true, default: true },
] as const satisfies readonly UiFeatureFlagDefinition[];

/**
 * The cookie that asks a backend serving the Workshop's pages itself for the new UI's page. A hint
 * for which page to send, not a permission: the old UI's menu sets it for a user the
 * `workshop-frontend-experimental` flag is on for, and the new UI clears it from its own menu, or once the flag has
 * been read as off.
 */
export const UI_VARIANT_COOKIE = "cfos-ui";

/** The value of `UI_VARIANT_COOKIE` that asks for the new UI. */
export const NEXT_UI_VARIANT = "next";

/**
 * The name the new UI gives the frames it hosts gatekeeper apps in, which a frame reads as its own
 * `window.name` on load. A gatekeeper app that ships its old design beside a new one may draw the
 * new one only under this name, so it follows whichever Workshop UI the user is in. A hint for
 * which design to draw, not a permission.
 */
export const NEXT_UI_FRAME_NAME = "cfos-ui-next";

type UiFeatureFlag = (typeof UI_FEATURE_FLAGS)[number];

/** Valid keys accepted by `useUiFeatureFlag()`. */
export type UiFeatureFlagName = UiFeatureFlag["key"];

/** Resolved boolean values for every registered UI feature flag. */
export type UiFeatureFlags = Record<UiFeatureFlagName, boolean>;

/** Flag values used by local Workshop development. */
export const DEV_UI_FEATURE_FLAGS = Object.fromEntries(
  UI_FEATURE_FLAGS.map((flag) => [flag.key, flag.dev] as const),
) as UiFeatureFlags;

/** Flag values used when Flagship is unavailable or unconfigured. */
export const DEFAULT_UI_FEATURE_FLAGS = Object.fromEntries(
  UI_FEATURE_FLAGS.map((flag) => [flag.key, flag.default] as const),
) as UiFeatureFlags;
