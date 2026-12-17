import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { scan, ScanError } from './scan.ts';
import { localClamd } from './testing/clamd.ts';
import { buildZip, EICAR } from './testing/zip.ts';

// Against clamd with infra/clamav/clamd.conf (started by the database tests' global setup): only
// what clamd fully scanned and found nothing in is clean (decision 0014).

/** `mib` MiB of zeros, produced 1 MiB at a time. */
const zeros = (mib: number) => ReadableStream.from(Array.from({ length: mib }, () => new Uint8Array(1024 * 1024)));

describe('scan', () => {
  it('passes clean content', async () => {
    expect(await scan(localClamd(), Buffer.from('Desviación 2026-041: temperatura fuera de rango en la cámara 3.\n'))).toEqual({ clean: true });
  });

  it('passes clean content streamed in many chunks', async () => {
    expect(await scan(localClamd(), zeros(4))).toEqual({ clean: true });
  });

  it('detects the EICAR test file, alone and inside an archive', async () => {
    expect(await scan(localClamd(), EICAR)).toEqual({ clean: false, signature: 'Eicar-Test-Signature' });
    const zipped = buildZip([{ name: 'word/media/eicar.com', data: EICAR }]);
    expect(await scan(localClamd(), zipped)).toEqual({ clean: false, signature: 'Eicar-Test-Signature' });
  });

  it('flags archives nested past MaxRecursion instead of skipping their depths', async () => {
    let nested = buildZip([{ name: 'leaf.txt', data: 'hoja' }]);
    for (let depth = 0; depth < 20; depth++) nested = buildZip([{ name: `level-${depth}.zip`, data: nested, method: 'store' }]);
    expect(await scan(localClamd(), nested)).toEqual({ clean: false, signature: 'Heuristics.Limits.Exceeded.MaxRecursion' });
  });

  // ClamAV trims an archive member past MaxFileSize to that size and scans only the head, without
  // any alert (verified with clamscan --debug: "trimming output size to maxfilesize"). Members past
  // the limit are refused by kernel/files.ts before anything reads them.

  it('flags an encrypted archive instead of passing what it cannot read', async () => {
    const encrypted = buildZip([{ name: 'secret.txt', data: 'texto', encrypted: true, raw: deflateRawSync(Buffer.from('opaque bytes')) }]);
    expect(await scan(localClamd(), encrypted)).toEqual({ clean: false, signature: 'Heuristics.Encrypted.Zip' });
  });

  it('never passes content longer than StreamMaxLength', async () => {
    const error = await scan(localClamd(), zeros(101)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScanError);
    expect((error as ScanError).code).toBe('scan_limit_exceeded');
  }, 30_000);
});
