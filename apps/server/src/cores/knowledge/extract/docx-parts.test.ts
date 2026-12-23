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

  it('numbers its paragraphs with the numbering it names, and with none when it names none', async () => {
    const list = (label: string) =>
      wordml('numbering', `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="${label}%1"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>`);
    const text = async (documentRels: string | undefined) => {
      const bytes = docx({
        documentBody: '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Limpieza</w:t></w:r></w:p>',
        ...(documentRels === undefined ? {} : { documentRels }),
        extra: [
          { name: 'word/numbering.xml', data: list('A-') },
          { name: 'word/numbering2.xml', data: list('B-') },
        ],
      });
      return (await extract(bytes, 'docx', 'document', (b) => openZip(b, DOCX_ZIP_LIMITS))).text;
    };
    expect(await text(rels(`<Relationship Id="rId1" Type="${OFFICE}/numbering" Target="numbering2.xml"/>`))).toBe('B-1 Limpieza');
    expect(await text(undefined)).toBe('Limpieza');
  });
});
