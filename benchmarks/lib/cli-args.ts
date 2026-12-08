/**
 * The benchmark's command-line arguments, without the "--" separator that `pnpm bench -- <flags>`
 * may pass through. Whether pnpm strips it depends on the pnpm version and platform: on the GitHub
 * runner it was passed on, and node:util parseArgs then read every flag after it as a positional
 * argument, so the run silently used the defaults (v1, default strategies).
 */
export function benchArgv(argv: readonly string[] = process.argv.slice(2)): string[] {
  return argv[0] === "--" ? argv.slice(1) : [...argv];
}
