import type { GmailGroupSession } from "./types";
import type { GoogleGroup } from "./groups-types";

/**
 * One Google Group the connected account belongs to, shared with the group's direct members.
 *
 * It reads the group's details and direct members (the `GoogleGroup` methods) and, unless the
 * connection leaves the mail out, the mail sent to the group (the `GmailGroupSession` methods),
 * which its description says. On a connection without the mail, those methods throw, saying so,
 * without reading anything.
 */
export type GoogleGroupSession = GoogleGroup & GmailGroupSession;
