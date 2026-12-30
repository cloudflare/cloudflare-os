// Vite+ per-package settings: the shared configurator tasks plus the two-pass Node/workerd `test`
// task that generates the configurator modules first.
export { withWorkerdTests as default } from "@gadgets/scripts/gatekeeper-configurator";
