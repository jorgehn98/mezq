import { describe, expect, it } from 'vitest';
import { en } from '../../i18n/en.ts';
import { es } from '../../i18n/es.ts';
import { versionReason } from './version-reason.ts';

const failed = (stage: string, code: string, retryable = false) => ({ state: 'failed' as const, rejection: null, failure: { stage, code }, retryable });

describe('versionReason', () => {
  it('says why an extraction failed for good by its reason, never «save it as a PDF with text» for a damaged file', () => {
    for (const m of [es, en]) {
      expect(versionReason(m, failed('extract', 'pdf_unreadable'))).toBe(m.app.documents.failures.pdf_unreadable);
      expect(versionReason(m, failed('extract', 'docx_unreadable'))).toBe(m.app.documents.failures.docx_unreadable);
      expect(versionReason(m, failed('extract', 'integrity_mismatch'))).toBe(m.app.documents.failures.integrity_mismatch);
    }
    expect(versionReason(es, failed('extract', 'pdf_unreadable'))).not.toMatch(/con texto/);
  });

  it('asks for the stored copy that is missing back, but for the file again when its upload is what is gone', () => {
    expect(versionReason(es, failed('extract', 'object_missing', true))).toBe(es.app.documents.failures.extractMissing);
    expect(versionReason(es, failed('scan', 'object_missing'))).toBe(es.app.documents.failures.final);
  });

  it('gives active content the extraction found the scan’s own reason', () => {
    const rejected = { state: 'rejected' as const, rejection: { code: 'pdf_javascript', detail: null }, failure: null, retryable: false };
    expect(versionReason(es, rejected)).toBe(es.app.documents.rejections.pdf_javascript);
  });

  it('keeps a reason for a code it does not know', () => {
    expect(versionReason(es, failed('extract', 'something_new'))).toBe(es.app.documents.failures.extractFinal);
    expect(versionReason(es, failed('extract', 'something_new', true))).toBe(es.app.documents.failures.extractRetry);
  });
});
