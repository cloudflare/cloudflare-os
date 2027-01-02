import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";
import CLIENT from "./client.txt";

/** Gadget-format client code that draws a waiting upload, under the paths it is imported by. */
export const PREVIEW_FILES: UiModule[] = [{ path: "client.js", code: CLIENT }];
