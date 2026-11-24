import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";
import CHROME from "./shared/chrome.txt";

/** The files every preview of this gatekeeper imports, under the paths it imports them by. */
export const SHARED_PREVIEW_FILES: UiModule[] = [{ path: "ui/chrome.js", code: CHROME }];
