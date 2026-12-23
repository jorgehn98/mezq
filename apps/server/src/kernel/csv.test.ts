import { describe, expect, it } from 'vitest';
import { csvDocument, csvField } from './csv.ts';

describe('csvField', () => {
  it.each([
    ['at the start', '=1+1', "'=1+1"],
    ['after a semicolon, the list separator of Spanish and most EU spreadsheets', 'Ana;=1+1;x', "Ana;'=1+1;x"],
    ['after a semicolon and a space', 'x; +1', "x;' +1"],
    ['after a semicolon and a quote', 'x;"=1+1"', '"x;\'""=1+1"""'],
    ['after a comma', 'x,@SUM(1)', '"x,\'@SUM(1)"'],
    ['after a tab', 'x\t-1', "x\t'-1"],
    ['after a line break', 'uno\n=1+1', '"uno\n\'=1+1"'],
    ['more than once', '=1;=2', "'=1;'=2"],
    ['behind a leading tab', '\tx', "'\tx"],
  ])('keeps a formula %s from running', (_where, value, field) => {
    expect(csvField(value)).toBe(field);
  });

  it.each(['Ana Prueba', 'a = b; c', 'uno - dos', 'ana+qa@example.test', '2026-12-23T10:00:00.000Z'])('leaves «%s» as it is', (value) => {
    expect(csvField(value)).toBe(value);
  });
});

it('csvDocument starts with a byte order mark, so a spreadsheet reads it as UTF-8, and ends each row with CRLF', () => {
  expect(csvDocument([['name', 'n'], ['María', 1], [null, 'a,b']])).toBe('\uFEFFname,n\r\nMaría,1\r\n,"a,b"\r\n');
});
