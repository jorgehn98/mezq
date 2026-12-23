import { describe, expect, it } from 'vitest';
import { documentsQuery } from './documents.ts';
import { membersQuery } from './orgs.ts';

describe('a list’s search', () => {
  // Names are stored in NFC: the text pasted from a PDF or from macOS often comes decomposed.
  it.each([
    ['documents', documentsQuery],
    ['members', membersQuery],
  ])('is compared in the form names are stored in, and refuses what no name holds (%s)', (_, schema) => {
    expect(schema.parse({ q: ' Desviacio\u0301n ' }).q).toBe('Desviaci\u00f3n');
    expect(schema.safeParse({ q: '\u0000' }).success).toBe(false);
    expect(schema.safeParse({ q: 'a\u0000b' }).success).toBe(false);
  });
});
