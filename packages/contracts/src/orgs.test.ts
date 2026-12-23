import { expect, it } from 'vitest';
import { documentsQuery } from './documents.ts';
import { auditQuery, organizationsQuery } from './orgs.ts';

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
