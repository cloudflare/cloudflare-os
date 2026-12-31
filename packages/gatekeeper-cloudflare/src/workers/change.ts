import type { Card } from "./card";
import type { Comparison } from "./compare";
import type { UploadedFile } from "./form";

export type Json = Record<string, unknown>;

export type LiveVersion = { version_id: string; percentage: number };

/** What a change was prepared against. */
export type State = {
  /** By name. If one is different when the user approves, the change is not sent. */
  facts: Record<string, string>;
  /** The versions that were live. */
  live: LiveVersion[];
};

/** The `result` of a path on Cloudflare's API, unhidden. What it says is not for the caller. */
export type ReadCloudflare = (pathname: string) => Promise<unknown>;

/** One kind of change, and all that its queue needs to know about it. */
export type Change = {
  kind: { tag: string; label: string };
  title(worker: string): string;
  /** What approving it does, in the user's terms. */
  description: string;
  /** What its approval card quotes from Cloudflare. A read, because everyone here sees the card. */
  quotes(worker: string): string;
  /**
   * Checks a change against what is live, and fills in what it left out. What it returns is what
   * the user approves.
   */
  complete(call: {
    url: URL;
    /** The permanent ID of the Worker it was asked for. */
    workerId: string;
    body: Json;
    files: UploadedFile[];
    live: LiveVersion[];
    read: ReadCloudflare;
  }): Promise<{ url?: URL; body: Json } | { refuse: string }>;
  /**
   * What the approval card shows before the raw request. Built once, as the change is queued, and
   * kept for good, so it may hold no live code or value.
   */
  card(change: { body: Json; files: UploadedFile[]; live: LiveVersion[] }): Card;
  /** What a preview of a waiting change shows next to what is live now. Never stored. */
  compare?(change: {
    url: URL;
    body: Json;
    files: UploadedFile[];
    live: LiveVersion[];
    read: ReadCloudflare;
  }): Promise<Comparison>;
  /** Tells a change apart from others with the same title, in a few words. */
  label(body: Json): string | undefined;
  /** Puts the files of an approved form into the JSON to send. */
  encode?(body: Json, files: UploadedFile[]): Json;
};
