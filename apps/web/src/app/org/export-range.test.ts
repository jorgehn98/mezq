import { describe, expect, it } from 'vitest';
import { exportRange } from './export-range.ts';

describe('exportRange', () => {
  it('asks for the latest 10 000 events of a long trail when the form is empty', () => {
    expect(exportRange('', '', 25_000)).toEqual({ fromSeq: '15001', toSeq: '25000' });
  });

  it('asks for the whole of a short trail', () => {
    expect(exportRange('', '', 42)).toEqual({ fromSeq: '1', toSeq: '42' });
  });

  it('counts back from a typed end, and keeps a typed start', () => {
    expect(exportRange('', '30000', 50_000)).toEqual({ fromSeq: '20001', toSeq: '30000' });
    expect(exportRange('7', '', 50)).toEqual({ fromSeq: '7', toSeq: '50' });
  });

  it('starts at 1 and leaves the end to the server when the newest position is not known', () => {
    expect(exportRange('', '', undefined)).toEqual({ fromSeq: '1' });
  });

  it('leaves a malformed end for the contract to refuse', () => {
    expect(exportRange('', 'abc', 10)).toEqual({ fromSeq: '1', toSeq: 'abc' });
  });
});
