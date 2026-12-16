// The URL_IDS Workers KV namespace's schema, and the helpers that make and read its keys.
//
// A url id is what an address names a workspace or a gadget by (WorkspaceMetadata.urlId,
// GadgetSummary.urlId; see isUrlId() in workshop-shared), so that the address says nothing of the
// workspace's own id. The namespace says which workspace to ask about one:
//
//   <urlId>   The id (hex Durable Object id) of the workspace it names, or whose gadget it names.
//             Written by that workspace (OverseerImpl.publishUrlIds()) and deleted by it
//             once the gadget or the workspace is.
//
// An entry only points. The workspace decides what its url ids are and who may open what they
// name (OverseerDurableObject.open()), so an entry left behind, or one a deletion has yet to
// reach, opens nothing. A url id names one thing for its whole life, so an entry never changes.
//
// This file has no runtime dependency on any other backend module, so any of them may import it
// without creating a cycle.

/**
 * How long a location keeps what it read for a url id, in seconds. An entry never changes, so the
 * only stale answer is "no such url id", which KV keeps as long as any other: a link opened in
 * the moment before its entry is written stays unopenable there for this long, and no longer.
 */
const URL_ID_CACHE_TTL = 60;

/** A new url id: 128 random bits, as hex. */
export function newUrlId(): string {
  let bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytes.toHex();
}

/** The id of the workspace `urlId` leads to, if it leads to one. */
export function readUrlId(env: Pick<Cloudflare.Env, "URL_IDS">, urlId: string)
    : Promise<string | null> {
  return env.URL_IDS.get(urlId, {cacheTtl: URL_ID_CACHE_TTL});
}
