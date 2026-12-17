/** A refused audit operation. The message names the field or rule, never a value. */
export class AuditError extends Error {
  readonly code: 'audit_invalid_event' | 'audit_reason_required' | 'audit_unknown_action' | 'audit_invalid_query';
  constructor(code: AuditError['code'], detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'AuditError';
    this.code = code;
  }
}
