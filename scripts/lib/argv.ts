/**
 * The single home for reading `--flag value` CLI arguments under scripts/. A
 * stdlib-only leaf: the `scripts/ci/qa-*.ts` CLIs import it without pulling the
 * verdict engine or zod into their static import graph.
 */

/** Value of `--name <value>`, or undefined when the flag is absent or the last token. */
export function flagValue(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 || i === argv.length - 1 ? undefined : (argv[i + 1] as string);
}

/** True when `--name` appears anywhere in `argv`. */
export function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}
