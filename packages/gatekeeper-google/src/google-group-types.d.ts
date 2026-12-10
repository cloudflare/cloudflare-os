import type { RpcTarget } from "cloudflare:workers";
import type { GmailGroupSession } from "./types";
import type { GoogleGroup } from "./groups-types";

/**
 * A pagination cursor.
 *
 * Call `next()` repeatedly on the same RPC object and dispose it when finished. Drain it until
 * `next()` returns `null`; an empty array means only that this call made no visible progress.
 */
export interface Cursor<T> extends RpcTarget {
  /** The next batch, `[]` when more work remains, or `null` once exhausted. */
  next(): Promise<T[] | null>;
}

/** When a group's event starts or ends: a whole day, or a moment, with the time zone it was set in. */
export type GroupCalendarTime =
  | { kind: "date"; date: string }
  | { kind: "dateTime"; dateTime: Date; timeZone?: string };

/** A guest invited to a group's event. */
export type GroupCalendarGuest = {
  /** Lowercase; one of them is the group's own address. */
  email: string;
  name?: string;
  optional?: boolean;
  responseStatus?: "needsAction" | "declined" | "tentative" | "accepted";
};

/** An event the group is invited to, as a member of the group sees it. */
export type GroupCalendarEvent = {
  /** Google Calendar event ID. */
  id: string;
  title: string;
  start: GroupCalendarTime;
  end: GroupCalendarTime;
  status: "confirmed" | "tentative" | "cancelled";
  location?: string;
  /** The event's description, when asked for and set. */
  description?: string;
  organizer?: { email: string; name?: string };
  /** Who is invited, absent when the event hides its guests from each other. */
  guests?: GroupCalendarGuest[];
  /** The event's Google Meet link, when it has one. */
  meetLink?: string;
  /** Set on each occurrence of a recurring event: the series it belongs to. */
  recurringEventId?: string;
};

/** Which of a group's events to read. */
export type GroupCalendarListOptions = {
  /** The window's start; events ending after it are included. */
  timeMin: Date;
  /** The window's end, at most a year after `timeMin`; events starting before it are included. */
  timeMax: Date;
  /** Whether to include each event's description. */
  includeDescriptions?: boolean;
};

/** A Drive file shared with the group. */
export type GroupDriveFile = {
  /** Google Drive file ID. */
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: Date;
  /** Bytes, for a file with content of its own; Google Docs, Sheets and Slides have none. */
  size?: number;
  /** Link to open the file in Drive. */
  webViewLink?: string;
  owners?: { email: string; name?: string }[];
};

/** Which of the group's files to list. */
export type GroupDriveListOptions = {
  /**
   * Only files whose name starts with this, as Drive's search matches names: by prefix, never
   * anywhere in the name, so `"plan"` doesn't find "Q3plan.pdf".
   */
  namePrefix?: string;
};

/** A format a Google Docs, Sheets or Slides file exports to. */
export type GroupDriveExportFormat =
  | "docx" | "odt" | "rtf" | "pdf" | "txt" | "html" | "epub" | "md"
  | "xlsx" | "ods" | "csv" | "tsv"
  | "pptx" | "odp";

/** A file's content, read whole: at most 10 MB. */
export type GroupDriveContent = {
  mimeType: string;
  size: number;
  content: ArrayBuffer;
};

/**
 * One Google Group the connected account belongs to, shared with the group's direct members.
 *
 * Every connection reads the group's details and direct members (the `GoogleGroup` methods). Each
 * connection also includes some of these parts, which its description lists:
 *
 * - the mail sent to the group (the `GmailGroupSession` methods), unless it leaves the mail out;
 * - the events the group is invited to (`listEvents()`), only when it includes them;
 * - the Drive files shared with the group (`listFiles()`, `getFile()`, `readFile()`,
 *   `exportFile()`), only when it includes them.
 *
 * A method of a part the connection doesn't include throws, saying so, without reading anything.
 */
export interface GoogleGroupSession extends GoogleGroup, GmailGroupSession {
  /**
   * The events the group is invited to between `options.timeMin` and `options.timeMax`, in start
   * order, read from the connected account's own calendar. An event is the group's when the group
   * itself is a guest, not when only some of its members are, and the connected account organized
   * it or its organizer is on one of the group's own domains, since anyone can send an invitation
   * naming the group (on a connection that takes the group's mail from anyone, any organizer
   * counts). Throws unless the connection includes the group's events.
   */
  listEvents(options: GroupCalendarListOptions): Promise<GroupCalendarEvent[]>;

  /**
   * The Drive files shared with the group, which it can read or edit, most recently modified
   * first. Files shared with some of its members alone are not the group's. This and the other
   * file methods throw unless the connection includes the group's Drive files.
   */
  listFiles(options?: GroupDriveListOptions): Promise<Cursor<GroupDriveFile>>;

  /** One file shared with the group, by the `id` of a `GroupDriveFile`. Throws if it isn't the group's. */
  getFile(id: string): Promise<GroupDriveFile>;

  /**
   * The content of a file shared with the group that has content of its own, such as a PDF or an
   * image. Throws for a Google Docs, Sheets or Slides file, which `exportFile()` reads, and for a
   * file the group's members aren't allowed to download.
   */
  readFile(id: string): Promise<GroupDriveContent>;

  /** A Google Docs, Sheets or Slides file shared with the group, exported as `format`. */
  exportFile(id: string, format: GroupDriveExportFormat): Promise<GroupDriveContent>;
}
