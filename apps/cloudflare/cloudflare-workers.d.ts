/** The part of the platform module this example imports; only a Worker toolchain resolves it. */
declare module 'cloudflare:workers' {
  export function waitUntil(promise: Promise<unknown>): void;
}
