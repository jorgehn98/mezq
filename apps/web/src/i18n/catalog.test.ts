import { AUDIT_ACTOR_ROLES } from '@mezq/contracts/orgs';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '@mezq/contracts';
import { messagesFor } from './index.ts';

describe('the catalogs', () => {
  it.each(LOCALES)('name every role an audit actor can act in (%s)', (locale) => {
    expect(Object.keys(messagesFor(locale).app.audit.actorRoles).sort()).toEqual([...AUDIT_ACTOR_ROLES].sort());
  });
});
