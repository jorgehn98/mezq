import { describe, expect, it } from 'vitest';
import { openZip } from '../../../kernel/files.ts';
import { docx, rels, wordml } from '../../../kernel/testing/uploads.ts';
import { DOCX_ZIP_LIMITS, extract } from './index.ts';

// The reader takes the main part and its styles from the package's relationships, as Word does and as
// the structural check judges them (DOC-D8).

const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

describe('the main part of a DOCX', () => {
  it('is the one the package names, with its own styles, not a word/document.xml nobody opens', async () => {
    const bytes = docx({
      mainPart: 'word/document2.xml',
      documentBody: '<w:p><w:pPr><w:pStyle w:val="T1"/></w:pPr><w:r><w:t>Lote rechazado</w:t></w:r></w:p>',
      documentRels: rels(`<Relationship Id="rId1" Type="${OFFICE}/styles" Target="styles2.xml"/>`),
      extra: [
        { name: 'word/styles2.xml', data: wordml('styles', '<w:style w:type="paragraph" w:styleId="T1"><w:name w:val="heading 1"/></w:style>') },
        { name: 'word/document.xml', data: wordml('document', '<w:body><w:p><w:r><w:t>Lote conforme</w:t></w:r></w:p></w:body>') },
        { name: 'word/styles.xml', data: wordml('styles', '') },
      ],
    });
    const { text, blocks } = await extract(bytes, 'docx', 'document', (b) => openZip(b, DOCX_ZIP_LIMITS));
    expect(text).toBe('Lote rechazado');
    expect(blocks).toMatchObject([{ kind: 'heading', level: 1 }]);
  });
});
