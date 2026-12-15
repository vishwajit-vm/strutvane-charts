/**
 * The one place `@strutvane/charts` writes to the terminal (listed in package.json
 * `strutvane.allowConsole`): the boot report of an invalid metric in `APP_ENV=local`.
 *
 * Why the console and not only the logger: the default log channel (`stack` → `daily`) writes to
 * `storage/logs/`, which a developer doesn't watch while `npm run dev` starts. A metric that was
 * switched off must be impossible to miss there, so in local development the provider also prints
 * it. Everywhere else only the logger reports it (`charts.metric_invalid`). The text never holds
 * a value from the database or the request: only the metric's name, the definition mistake and
 * the file it was defined in.
 *
 * @module
 */

/**
 * Print a boot report to stderr, framed so it stands out from the start-up output.
 *
 * @example
 * printBootReport(['Metric "posts.by_author" is switched off.', 'Fix: …'])
 */
export function printBootReport(lines: readonly string[]): void {
  const rule = '='.repeat(78)
  console.error(['', rule, ...lines, rule, ''].join('\n'))
}
