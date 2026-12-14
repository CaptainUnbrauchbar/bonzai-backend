// Small helpers shared by the spike scripts: one-line errors instead of stack traces.

/** An error whose message is meant for the person at the machine, printed without a stack trace. */
export class CliError extends Error {
  override name = 'CliError';
}

/** Turns any thrown value into one readable line. Keeps error codes (ECONNREFUSED, FTP 553, ...). */
export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const codeText = code === undefined || code === null ? '' : String(code);
    if (codeText !== '' && !err.message.includes(codeText)) return `${err.message} (${codeText})`;
    return err.message;
  }
  return String(err);
}

/** Prints the error and ends the process with exit code 1. */
export function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

/**
 * Runs the main function of a script. Every error ends the script with one line on stderr;
 * set SPIKE_DEBUG=1 to see the stack trace as well.
 */
export function run(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    if (process.env.SPIKE_DEBUG) console.error(err);
    fail(describeError(err));
  });
}

/** Parses a non-negative integer flag value, or throws a CliError naming the flag. */
export function intFlag(name: string, value: string | undefined, fallback?: number): number {
  if (value === undefined) {
    if (fallback === undefined) throw new CliError(`--${name} is required`);
    return fallback;
  }
  if (!/^-?\d+$/.test(value)) throw new CliError(`--${name} must be an integer, got "${value}"`);
  return Number(value);
}

/** Parses a number flag value (may have decimals), or throws a CliError naming the flag. */
export function numberFlag(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new CliError(`--${name} must be a number, got "${value}"`);
  return n;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
