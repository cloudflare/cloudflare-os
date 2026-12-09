import type { GmailGroupSession } from "./types";
import type { GoogleGroup } from "./groups-types";

/**
 * One Google Group the connected account belongs to, shared with the group's direct members.
 *
 * Its details and direct members, as a `GoogleGroup`, and the mail sent to it, as a
 * `GmailGroupSession`, unless the connection leaves mail out, in which case the mail methods
 * throw.
 */
export interface GoogleGroupSession extends GoogleGroup, GmailGroupSession {}
