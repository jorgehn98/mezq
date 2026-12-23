import { expect, it } from 'vitest';
import { documentsQuery } from './documents.ts';
import { acceptInvitationRequest, auditQuery, invitationRequest, organizationsQuery } from './orgs.ts';

it('refuses a filter with control characters, which Postgres would refuse as an error', () => {
  for (const text of ['a\u0000b', 'a\nb']) {
    expect(auditQuery.safeParse({ objectId: text }).success).toBe(false);
    expect(organizationsQuery.safeParse({ q: text }).success).toBe(false);
    expect(documentsQuery.safeParse({ q: text }).success).toBe(false);
  }
  // An identifier is compared as it is: never trimmed or normalized.
  expect(auditQuery.parse({ objectId: ' Año ' })).toEqual({ objectId: ' Año ' });
  expect(organizationsQuery.parse({ q: ' Año ' })).toEqual({ q: 'Año' });
});

it('takes from who invites a name with something to see, and none from who accepts (ORG-D9)', () => {
  const invite = (displayName: unknown) => invitationRequest.safeParse({ displayName, email: 'ana@example.test', roles: ['qa_reviewer'] });
  expect(invite('  Ana García  ').data?.displayName).toBe('Ana García');
  // Zero width space and joiner, Hangul filler: nobody could tell who signed.
  for (const nothing of ['', '   ', '\u200b\u200d', '\u3164', undefined, 'x'.repeat(101)]) expect(invite(nothing).success).toBe(false);
  expect(acceptInvitationRequest.safeParse({ token: 'a'.repeat(43), password: 'una frase larga 1', displayName: 'Otro nombre' }).success).toBe(false);
});
