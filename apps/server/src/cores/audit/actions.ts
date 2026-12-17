import { AuditError } from './errors.ts';

/**
 * An audited action as its owning core declares it once, next to the command that performs it.
 * Only values returned by defineAction are accepted by record(), so the reason rule cannot be
 * bypassed with an ad hoc object.
 */
export interface AuditAction {
  /** `<core>.<object>.<verb>`, lowercase: `organizations.membership.role_changed`. */
  readonly name: string;
  /** Annex 11 / Part 11: the actor must state why. record() refuses the event without a reason. */
  readonly reasonRequired: boolean;
}

const NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const defined = new Map<string, AuditAction>();

export function defineAction(name: string, options: { reason: 'required' | 'optional' }): AuditAction {
  if (!NAME.test(name)) throw new AuditError('audit_unknown_action', 'action names are <core>.<object>.<verb>');
  const reasonRequired = options.reason === 'required';
  const existing = defined.get(name);
  if (existing) {
    // A module evaluated twice declares the same action again; a different rule is a conflict.
    if (existing.reasonRequired !== reasonRequired) {
      throw new AuditError('audit_unknown_action', `${name} is already defined with another reason rule`);
    }
    return existing;
  }
  const action = Object.freeze({ name, reasonRequired });
  defined.set(name, action);
  return action;
}

/** Whether `action` is the declared value for its name. */
export function isDefined(action: AuditAction): boolean {
  return defined.get(action.name) === action;
}
