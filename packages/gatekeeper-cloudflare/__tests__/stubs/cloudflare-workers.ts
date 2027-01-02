/**
 * Stands in for `cloudflare:workers`, which only exists inside workerd, so that modules with an
 * `RpcTarget` can be imported in Node. What needs the real one is tested in `workerd/`.
 */
export class RpcTarget {}
