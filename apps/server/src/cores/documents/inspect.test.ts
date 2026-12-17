import { describe, expect, it } from 'vitest';
import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, openZip } from '../../kernel/files.ts';
import { inspectDocx, inspectPdf, inspectText, InspectionError } from './inspect.ts';
import { docx, emptyPasswordPdf, objectStream, OLE2, pdf, rels } from './testing/fixtures.ts';

const codeOf = (run: () => void): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof InspectionError) return error.code;
    throw error;
  }
};
const openDocx = (bytes: Buffer) => openZip(bytes, { maxEntries: MAX_ZIP_ENTRIES, maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES });
const docxCode = (bytes: Buffer) => codeOf(() => inspectDocx(openDocx(bytes)));
const pdfCode = (bytes: Buffer) => codeOf(() => inspectPdf(bytes));

describe('inspectPdf', () => {
  it('passes a plain PDF, also one with an unfiltered object stream and harmless actions', () => {
    expect(pdfCode(pdf())).toBeUndefined();
    expect(pdfCode(pdf({ catalogExtra: '/OpenAction [3 0 R /Fit] ', objects: [objectStream('<< /S /URI /URI (https://example.eu) >>')] }))).toBeUndefined();
  });

  it('refuses an encrypted PDF, also with an empty user password, which clamd lets through', () => {
    expect(pdfCode(emptyPasswordPdf())).toBe('pdf_encrypted');
    expect(pdfCode(pdf({ trailerExtra: '/Encr#79pt 5 0 R ' }))).toBe('pdf_encrypted');
  });

  it('refuses JavaScript in the clear, with escaped names and inside a compressed object stream', () => {
    expect(pdfCode(pdf({ catalogExtra: '/OpenAction << /S /JavaScript /JS (app.alert(1)) >> ' }))).toBe('pdf_javascript');
    expect(pdfCode(pdf({ catalogExtra: '/OpenAction << /S /Java#53cript /JS (app.alert(1)) >> ' }))).toBe('pdf_javascript');
    expect(pdfCode(pdf({ objects: [objectStream('<< /S /JavaScript /JS (app.alert(1)) >>')] }))).toBe('pdf_javascript');
    // The same object stream found by its /N and /First alone, after a comment before the keyword.
    const untyped = objectStream('<< /S /JavaScript /JS (x) >>').toString('latin1').replace('/Type /ObjStm ', '').replace('>>\nstream', '>> % hidden\nstream');
    expect(pdfCode(pdf({ objects: [Buffer.from(untyped, 'latin1')] }))).toBe('pdf_javascript');
    // A dictionary read as pdf.js reads it: delimiters inside its strings do not end it early.
    expect(pdfCode(pdf({ objects: [objectStream('<< /S /JavaScript /JS (x) >>', '/Note (<<) ')] }))).toBe('pdf_javascript');
  });

  it('refuses launch actions, attachments, XFA forms and other active content', () => {
    expect(pdfCode(pdf({ catalogExtra: '/OpenAction << /S /Launch /F (cmd.exe) >> ' }))).toBe('pdf_launch');
    expect(pdfCode(pdf({ catalogExtra: '/Names << /EmbeddedFiles 5 0 R >> ', objects: ['<< /Names [] >>'] }))).toBe('pdf_embedded_file');
    expect(pdfCode(pdf({ catalogExtra: '/AcroForm << /XFA 5 0 R >> ', objects: ['<< >>'] }))).toBe('pdf_xfa');
    expect(pdfCode(pdf({ catalogExtra: '/OpenAction << /S /SubmitForm /F (https://x.example) >> ' }))).toBe('pdf_active_content');
  });

  it('refuses object streams it cannot read whole: other filters, decode parameters, an indirect filter', () => {
    const hex = Buffer.from('<< /Type /ObjStm /N 1 /First 5 /Filter /ASCIIHexDecode >>\nstream\n3130>\nendstream', 'latin1');
    expect(pdfCode(pdf({ objects: [hex] }))).toBe('pdf_unsupported_filter');
    expect(pdfCode(pdf({ objects: [objectStream('<< >>', '/DecodeParms << /Predictor 12 /Columns 4 >> ')] }))).toBe('pdf_unsupported_filter');
    const indirect = objectStream('<< >>').toString('latin1').replace('/Filter /FlateDecode', '/Filter 9 0 R');
    expect(pdfCode(pdf({ objects: [Buffer.from(indirect, 'latin1')] }))).toBe('pdf_unsupported_filter');
  });

  it('refuses an object stream that does not inflate, and anything that is not a PDF', () => {
    const broken = Buffer.from('<< /Type /ObjStm /N 1 /First 5 /Filter /FlateDecode >>\nstream\nnot deflate data\nendstream', 'latin1');
    expect(pdfCode(pdf({ objects: [broken] }))).toBe('pdf_malformed');
    expect(pdfCode(Buffer.from('%!PS-Adobe-3.0\n'))).toBe('pdf_malformed');
  });
});

describe('inspectDocx', () => {
  it('passes a Word document with a hyperlink and an embedded OLE object', () => {
    const hyperlink = rels('<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.eu" TargetMode="External"/>');
    expect(docxCode(docx({ documentRels: hyperlink, extra: [{ name: 'word/embeddings/oleObject1.bin', data: OLE2 }] }))).toBeUndefined();
  });

  it('refuses macros, by part and by content type', () => {
    expect(docxCode(docx({ extra: [{ name: 'word/vbaProject.bin', data: OLE2 }] }))).toBe('docx_macros');
    expect(docxCode(docx({ main: 'application/vnd.ms-word.document.macroEnabled.main+xml' }))).toBe('docx_macros');
  });

  it('refuses ActiveX controls, remote templates and images, and DDE fields', () => {
    expect(docxCode(docx({ extra: [{ name: 'word/activeX/activeX1.xml', data: '<ax:ocx xmlns:ax="x"/>' }] }))).toBe('docx_activex');
    const template = rels(`<Relationship Id='rId1' TargetMode='External' Target='https://x.example/t.dotm' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate'/>`);
    expect(docxCode(docx({ documentRels: template }))).toBe('docx_external_link');
    const image = rels('<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://x.example/p.png" TargetMode="External"/>');
    expect(docxCode(docx({ documentRels: image }))).toBe('docx_external_link');
    expect(docxCode(docx({ documentBody: '<w:p><w:r><w:instrText> DDEAUTO c:\\\\windows\\\\system32\\\\cmd.exe "/k calc" </w:instrText></w:r></w:p>' }))).toBe('docx_dde');
  });

  it('judges relationships and fields after decoding them, as Word reads them', () => {
    const encoded = rels('<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://x.example/t.dotm" TargetMode="Exte&#114;nal"/>');
    expect(docxCode(docx({ documentRels: encoded }))).toBe('docx_external_link');
    // A > inside a value does not end the element before TargetMode.
    const quoted = rels('<Relationship Id="rId1" Target="a>b" TargetMode="External" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject"/>');
    expect(docxCode(docx({ documentRels: quoted }))).toBe('docx_external_link');
    const prefixed = rels('<pr:Relationship xmlns:pr="http://schemas.openxmlformats.org/package/2006/relationships" Id="rId1" Type="http://x/image" Target="https://x.example/p.png" TargetMode="External"/>');
    expect(docxCode(docx({ documentRels: prefixed }))).toBe('docx_external_link');
    expect(docxCode(docx({ documentBody: '<w:p><w:r><w:instrText>&#68;DEAUTO c:\\\\x.exe</w:instrText></w:r></w:p>' }))).toBe('docx_dde');
    // One field code split across runs, as Word writes it after edits.
    const split = '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>D</w:instrText></w:r><w:r><w:instrText xml:space="preserve">DEAUTO c:\\\\x.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
    expect(docxCode(docx({ documentBody: split }))).toBe('docx_dde');
    expect(docxCode(docx({ documentBody: '<w:p><w:fldSimple w:instr=" DDE c:\\\\x.exe "/></w:p>' }))).toBe('docx_dde');
    // An ordinary field passes.
    expect(docxCode(docx({ documentBody: '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>' }))).toBeUndefined();
  });

  it('reads relationships by namespace: a prefixed decoy beside the real TargetMode changes nothing', () => {
    // The package reads the unprefixed TargetMode; a namespaced one with another value is not it.
    const decoy = rels('<Relationship xmlns:x="urn:decoy" x:TargetMode="Internal" TargetMode="External" Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://x.example/t.dotm"/>');
    expect(docxCode(docx({ documentRels: decoy }))).toBe('docx_external_link');
    // A Relationship outside the relationships namespace is not one the package follows.
    const foreign = '<?xml version="1.0"?><Relationships xmlns="urn:not-opc"><Relationship Id="rId1" Type="t" Target="https://x.example" TargetMode="External"/></Relationships>';
    expect(docxCode(docx({ documentRels: foreign }))).toBeUndefined();
  });

  it('finds a DDE field inside mc:AlternateContent, in whichever branch Word takes', () => {
    const alternate = (choice: string, fallback: string) =>
      `<w:p><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="w14">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent></w:p>`;
    const field = (code: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${code}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(docxCode(docx({ documentBody: alternate(field('DDEAUTO c:\\\\x.exe'), '<w:r><w:t>x</w:t></w:r>') }))).toBe('docx_dde');
    expect(docxCode(docx({ documentBody: alternate('<w:r><w:t>x</w:t></w:r>', field(' DDE c:\\\\x.exe ')) }))).toBe('docx_dde');
    expect(docxCode(docx({ documentBody: alternate(field(' PAGE '), '<w:r><w:t>1</w:t></w:r>') }))).toBeUndefined();
  });
  it('refuses a part it cannot read whole, and a DOCTYPE', () => {
    expect(docxCode(docx({ documentBody: '<w:p><w:r></w:p>' }))).toBe('docx_xml_invalid');
    expect(docxCode(docx({ documentRels: '<!DOCTYPE r [<!ENTITY x "External">]><Relationships/>' }))).toBe('docx_xml_invalid');
    expect(docxCode(docx({ documentBody: '<w:p><w:r><w:t>&constructor;</w:t></w:r></w:p>' }))).toBe('docx_xml_invalid');
  });
  it('refuses an archive that is not a Word document', () => {
    const notWord = docx().toString('latin1').replaceAll('word/document.xml', 'word/documenx.xml');
    expect(docxCode(Buffer.from(notWord, 'latin1'))).toBe('docx_not_word');
  });
});

describe('inspectText', () => {
  it('passes UTF-8 text and refuses other encodings or control characters', () => {
    expect(codeOf(() => inspectText(Buffer.from('Desviación 2026-041\r\n\tCAPA propuesta\n')))).toBeUndefined();
    expect(codeOf(() => inspectText(Buffer.from([0x44, 0xe9, 0x0a])))).toBe('text_not_utf8');
    expect(codeOf(() => inspectText(Buffer.from('texto\u0000oculto')))).toBe('text_not_utf8');
  });
});