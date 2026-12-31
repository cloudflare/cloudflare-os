// What a gadget's server may import from `cloudflare:workers` that `@cloudflare/workers-types` does
// not declare yet: `restore`, the name of the method that recreates the target of a persistent stub
// made with `ctx.restore(params)`, which the package does declare. The module is declared there as
// `export = CloudflareWorkersModule`, so the symbol is added to that namespace; at test time vitest
// aliases the specifier to `__tests__/stubs/cloudflare-workers.ts`.
declare namespace CloudflareWorkersModule {
  export const restore: unique symbol;
}
