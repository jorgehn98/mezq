/** What playwright.config.ts sets for the end-to-end server; nothing else of the shell reaches it. */
const FROM_RUN = [
  'PORT',
  'MEZQ_PUBLIC_ORIGIN',
  'MEZQ_CLIENT_IP_HEADER',
  'MEZQ_APP_DATABASE_URL',
  'MEZQ_OPERATOR_DATABASE_URL',
  'SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'MEZQ_MAILPIT_URL',
] as const;

/**
 * The end-to-end server's environment, written out: the run's settings (local stack only) plus
 * `extra` (Storage and clamd of this run). Never the shell's: a developer's OPENROUTER_API_KEY or any
 * other key must not reach a server that tests run against (main.ts would use it for live calls).
 */
export function serverEnvironment(source: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of FROM_RUN) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}
