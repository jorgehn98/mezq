import { describe, expect, it } from 'vitest';
import { passageParts } from './passage-parts.ts';

describe('passageParts', () => {
  const content = 'Línea 3: etiquetas ilegibles. Las cajas no salieron.';

  it('cuts the passage at the stored offsets, as they are', () => {
    // «etiquetas ilegibles» starts after «Línea 3: » (9 UTF-16 units).
    expect(passageParts(content, { start: 9, end: 28 })).toEqual({ before: 'Línea 3: ', quote: 'etiquetas ilegibles', after: '. Las cajas no salieron.' });
  });

  it('counts UTF-16 units: an astral character takes two', () => {
    expect(passageParts('𝔸 lote ilegible', { start: 3, end: 7 })?.quote).toBe('lote');
  });

  it('shows the passage without a highlight when there is no match or it does not fit', () => {
    expect(passageParts(content, null)).toBeUndefined();
    expect(passageParts(content, { start: 40, end: 400 })).toBeUndefined();
    expect(passageParts(content, { start: 5, end: 5 })).toBeUndefined();
  });
});
