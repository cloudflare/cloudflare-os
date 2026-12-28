// Installed with upstream's tests, not with this package.
declare module "shell-quote" {
  export function parse(command: string): (string | object)[];
}
