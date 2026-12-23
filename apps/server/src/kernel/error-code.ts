/**
 * What a log line may say of an error: its `code` (a driver's, Storage's, a core's) or else its class
 * name. Never its message, its detail or its stack, which can quote customer values.
 */
export function errorCode(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return [code, name].find((v): v is string => typeof v === 'string' && /^\w{1,64}$/.test(v)) ?? 'unknown';
}
