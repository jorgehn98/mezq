import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, openZip } from './files.ts';
import { inspectDocx, inspectPdf, inspectText, InspectionError, INSPECTION_LIMITS, structuralCheck } from './inspect.ts';
import { docx, emptyPasswordPdf, objectStream, OLE2, pdf, rels, wordml } from './testing/uploads.ts';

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
  it('passes a plain PDF, also one with harmless actions in an object stream, compressed or not', () => {
    expect(pdfCode(pdf())).toBeUndefined();
    expect(pdfCode(pdf({ objects: ['<< /Type /ObjStm /N 1 /First 5 /Length 53 >>\nstream\n10 0 << /S /URI /URI (https://example.eu) >>\nendstream'] }))).toBeUndefined();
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
    // Without a filter its names are among the file's bytes.
    expect(pdfCode(pdf({ objects: ['<< /Type /ObjStm /N 1 /First 5 >>\nstream\n10 0 << /S /JavaScript >>\nendstream'] }))).toBe('pdf_javascript');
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

  // How a reader may find a compressed object stream that a narrower check would skip. Each case holds a
  // Launch action, except the last ones, whose action is another.
  const launch = (from = '', to = '') => {
    const stream = objectStream('<< /S /Launch /F (cmd.exe) >>').toString('latin1');
    if (!stream.includes(from)) throw new Error('the fixture does not hold what the case replaces');
    return Buffer.from(stream.replace(from, () => to), 'latin1');
  };
  const withHeader = (header: string) => Buffer.concat([pdf(), Buffer.from(`${header}\n`, 'latin1'), launch(), Buffer.from('\nendobj\n', 'latin1')]);

  it.each(['9 0 obj', '9 0obj', '9 0. obj', '+9 +0 obj', '9 0 % note\nobj', '9 0 obj% note\n'])('finds a compressed object stream under the header «%s», as readers do', (header) => {
    expect(pdfCode(withHeader(header))).toBe('pdf_launch');
  });

  it('refuses an object stream whose data readers start elsewhere: something between stream and its line end', () => {
    // Deflate data whose first byte is «(», so the keyword ends there: what a check that did not look inflates.
    const decoy = deflateSync(Buffer.from('10 0 << >>'), { windowBits: 10 }).toString('latin1');
    expect(decoy).toMatch(/^\([^\r\n]*$/);
    expect(pdfCode(pdf({ objects: [launch('stream\n', `stream${decoy}\n`)] }))).toBe('pdf_malformed');
    expect(pdfCode(pdf({ objects: [launch('stream\n', 'stream \n')] }))).toBe('pdf_malformed');
    for (const end of ['\r\n', '\r']) expect(pdfCode(pdf({ objects: [launch('stream\n', `stream${end}`)] }))).toBe('pdf_launch');
  });

  it('refuses an object stream that names its filter twice, which readers resolve differently', () => {
    expect(pdfCode(pdf({ objects: [launch('/Filter /FlateDecode', '/F /ASCIIHexDecode /Filter /FlateDecode')] }))).toBe('pdf_unsupported_filter');
    expect(pdfCode(pdf({ objects: [launch('/Filter /FlateDecode', '/Filter /ASCIIHexDecode /Filter /FlateDecode')] }))).toBe('pdf_unsupported_filter');
  });

  it('refuses a dictionary that ends in one place here and in another for a reader', () => {
    // A >> inside an array closes nothing for pdf.js, and the data of a nested stream or inline image is skipped.
    for (const value of ['[ [ >> >> >> ] ]', '[ << /Length 5 >> stream\n] >> \nendstream ]', '[ BI /W 1 ID ] >> \nEI ]']) {
      expect(pdfCode(pdf({ objects: [launch('<< ', `<< /X ${value} `)] })), value).toBe('pdf_malformed');
    }
    expect(pdfCode(pdf({ objects: [launch('<< ', '<< /X [ << /Y [ 1 ] >> (>>) ] ')] }))).toBe('pdf_launch');
    // Nor does a >> close a nested dictionary that has a name waiting for its value, or a key that is not a name.
    for (const value of ['<< /A >> >>', '<< /A /B /C >> >>', '<< 5 /A >> >>', '[ << /A >> >> ]', '<< /A ] >>', '<< /A << /B >> >> >>', '<< /#41 % >>\n >> >>']) {
      expect(pdfCode(pdf({ objects: [launch('<< ', `<< /X ${value} `)] })), value).toBe('pdf_malformed');
    }
    expect(pdfCode(pdf({ objects: [launch('<< ', `<< /X ${'['.repeat(1000)}${']'.repeat(1000)} `)] }))).toBe('pdf_malformed');
    expect(pdfCode(pdf({ objects: [launch('<< ', '<< /X << /A << /B 1 0 R /C [ 1 0 R /D ] >> /E (>>) /F <3e3e> /G null >> ')] }))).toBe('pdf_launch');
  });

  it('refuses scripts of rendition actions and of 3D streams, also in a compressed object stream', () => {
    expect(pdfCode(pdf({ catalogExtra: '/OpenAction << /S /Rendition /JS (app.alert(1)) >> ' }))).toBe('pdf_active_content');
    expect(pdfCode(pdf({ objects: [objectStream('<< /S /Rendition /JS (app.alert(1)) >>')] }))).toBe('pdf_active_content');
    expect(pdfCode(pdf({ objects: ['<< /Type /3D /Subtype /U3D /OnInstantiate 6 0 R /Length 1 >>\nstream\nx\nendstream'] }))).toBe('pdf_javascript');
  });

  it('passes a signed PDF and long plain dictionaries, whatever their length', () => {
    // A PAdES signature with its revocation data: 200 KiB of DER, 400 KiB of hexadecimal.
    const signature = `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 840 410440 1200] /Contents <${'30'.repeat(200 * 1024)}> >>`;
    expect(pdfCode(pdf({ catalogExtra: '/AcroForm << /SigFlags 3 /Fields [5 0 R] >> ', objects: [signature] }))).toBeUndefined();
    const children = `<< /Type /StructElem /S /Document /K [${Array.from({ length: 20_000 }, (_, i) => `${i + 10} 0 R`).join(' ')}] >>`;
    expect(pdfCode(pdf({ objects: [children] }))).toBeUndefined();
    // What follows a long dictionary is still read, and so is a long dictionary of an object stream.
    expect(pdfCode(pdf({ objects: [signature, launch()] }))).toBe('pdf_launch');
    expect(pdfCode(pdf({ objects: [launch('<< ', `<< /X (${'x'.repeat(100_000)}) `)] }))).toBe('pdf_launch');
  });

  it('bounds the dictionaries it reads by the size of the file, not by how many headers point into them', () => {
    // Every header of a line opens a dictionary that runs to the next one, so each would read the line again.
    const line = `${'1 0 obj<<%'.repeat(6000)}\n>>\n`;
    expect(pdfCode(Buffer.from(`%PDF-1.7\n${line.repeat(17)}`, 'latin1'))).toBe('pdf_malformed');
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

  const DDE = '<w:p><w:r><w:instrText>DDEAUTO c:\\\\x.exe</w:instrText></w:r></w:p>';
  const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const root = (...targets: string[]) => rels(targets.map((target, i) => `<Relationship Id="rId${i}" Type="${OFFICE}/officeDocument" Target="${target}"/>`).join(''));

  it('judges the part the package names as its main one, whatever its name or folder', () => {
    // The name public reports attribute to files from Word Online.
    expect(docxCode(docx({ mainPart: 'word/document2.xml' }))).toBeUndefined();
    expect(docxCode(docx({ mainPart: 'word/document2.xml', rootRels: root('/word/document2.xml') }))).toBeUndefined();
    expect(docxCode(docx({ mainPart: 'word/document2.xml', documentBody: DDE }))).toBe('docx_dde');
    // A harmless word/document.xml nobody opens does not stand in for the main part.
    const decoy = { name: 'word/document.xml', data: wordml('document', '<w:body/>') };
    for (const mainPart of ['doc/main.xml', 'word/main.dat', 'main.rels']) {
      expect(docxCode(docx({ mainPart, documentBody: DDE, extra: [decoy] })), mainPart).toBe('docx_dde');
    }
  });

  it('finds a DDE field in any part that is XML by its content, not only in .xml parts of word/', () => {
    for (const name of ['other/header1.xml', 'word/header1.dat', 'word/header1.svg', 'word/_rels/header1.rels']) {
      const header = rels(`<Relationship Id="rId7" Type="${OFFICE}/header" Target="/${name}"/>`);
      expect(docxCode(docx({ documentRels: header, extra: [{ name, data: wordml('hdr', DDE) }] })), name).toBe('docx_dde');
    }
  });

  it('leaves alone an SVG image, also with a DOCTYPE, as drawing programs export it', () => {
    const image = rels(`<Relationship Id="rId7" Type="${OFFICE}/image" Target="media/image1.svg"/>`);
    const svg = '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>';
    expect(docxCode(docx({ documentRels: image, extra: [{ name: 'word/media/image1.svg', data: svg }] }))).toBeUndefined();
  });

  it('refuses a package whose main part is not one Word document: none, several, missing, outside or of another kind', () => {
    const none = rels('');
    const outside = rels(`<Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="https://x.example/d.xml" TargetMode="External"/>`);
    const several = [root('word/document.xml', 'word/document.xml'), rels(`<Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="urn:other/OfficeDocument" Target="x.xml"/>`)];
    for (const rootRels of [none, ...several, root('word/missing.xml'), root('word/%64ocument.xml'), root('../word/document.xml')]) {
      expect(docxCode(docx({ rootRels })), rootRels).toBe('docx_not_word');
    }
    expect(docxCode(docx({ rootRels: outside }))).toBe('docx_external_link');
    // A workbook renamed to .docx.
    expect(docxCode(docx({ rootRels: root('xl/workbook.xml'), extra: [{ name: 'xl/workbook.xml', data: '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>' }] }))).toBe('docx_not_word');
  });

  it('accepts a package in the strict namespaces', () => {
    const strict = rels('<Relationship Id="rId1" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument" Target="word/document.xml"/>');
    expect(docxCode(docx({ rootRels: strict }))).toBeUndefined();
  });

  it('refuses content imported with altChunk, by its relationship and by its element', () => {
    for (const type of [`${OFFICE}/aFChunk`, 'http://purl.oclc.org/ooxml/officeDocument/relationships/afChunk']) {
      const chunk = rels(`<Relationship Id="rId1" Type="${type}" Target="chunk.docx"/>`);
      expect(docxCode(docx({ documentRels: chunk, extra: [{ name: 'word/chunk.docx', data: docx({ documentBody: DDE }) }] })), type).toBe('docx_alt_chunk');
    }
    expect(docxCode(docx({ documentBody: '<w:altChunk xmlns:r="urn:r" r:id="rId1"/>' }))).toBe('docx_alt_chunk');
  });

  it('passes custom XML with accented names, and one whose namespace prefixes only look like Word’s', () => {
    const item = (xml: string) => docxCode(docx({ extra: [{ name: 'customXml/item1.xml', data: xml }] }));
    expect(item('<Código año="2026">1</Código>')).toBeUndefined();
    // The prefix «w» + U+FEFF is another prefix: the field is still Word's.
    expect(docxCode(docx({ documentBody: DDE.replace('<w:p>', '<w:p xmlns:w\ufeff="urn:decoy">') }))).toBe('docx_dde');
  });

  const R = `xmlns:r="${OFFICE}"`;
  const DTD = '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">';
  const relationship = (id: string, type: string, target: string, mode = '') => `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"${mode && ` TargetMode="${mode}"`}/>`;

  it('tells an SVG image by its root element, whatever relationships the package has', () => {
    const image = (xml: string, others = '') =>
      docxCode(docx({ documentRels: rels(relationship('rId7', 'image', 'media/image1.svg') + others), extra: [{ name: 'word/media/image1.svg', data: xml }, { name: 'word/tema.svg.xml', data: wordml('styles', '') }] }));
    // A percent sign or «.svg» in the target of another relationship says nothing about the image.
    expect(image(`${DTD}<svg/>`, relationship('rId8', 'hyperlink', '#Secci%C3%B3n') + relationship('rId9', 'styles', 'tema.svg.xml'))).toBeUndefined();
    // Readers load what a header reference asks for, though its relationship says «image».
    expect(image(wordml('hdr', DDE))).toBe('docx_dde');
    expect(image(wordml('hdr', DDE).replace('?>', `?>${DTD}`))).toBe('docx_xml_invalid');
    expect(image(`<!-- --><w:hdr xmlns:w="urn:w"/><!-- --><svg/>`)).toBe('docx_xml_invalid');
    // Only an .svg part is an SVG image.
    expect(docxCode(docx({ extra: [{ name: 'word/header1.xml', data: `${DTD}<svg/>` }] }))).toBe('docx_xml_invalid');
  });

  it('accepts an outside target only for hyperlinks, by the elements that use it and not by its declared type', () => {
    const link = rels(relationship('rId7', 'hyperlink', 'https://x.example/p.png', 'External'));
    const using = (body: string) => docxCode(docx({ documentRels: link, documentBody: body }));
    const drawing = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
    expect(using(`<w:p><w:hyperlink ${R} r:id="rId7"><w:r><w:t>enlace</w:t></w:r></w:hyperlink></w:p>`)).toBeUndefined();
    expect(using(`<w:p><a:hlinkClick ${drawing} ${R} r:id="rId7"/><a:hlinkHover ${drawing} ${R} r:id="rId7"/></w:p>`)).toBeUndefined();
    for (const loads of [
      `<a:blip ${drawing} ${R} r:link="rId7"/>`,
      `<a:blip ${drawing} ${R} r:embed="rId7"/>`,
      `<w:sectPr><w:headerReference ${R} r:id="rId7"/></w:sectPr>`,
      `<w:pict ${R} r:pict="rId7"/>`,
      '<v:imagedata xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" o:relid="rId7"/>',
      `<a:blip ${drawing} xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships" r:link="rId7"/>`,
      `<w:p><w:hyperlink ${R} r:id="rId7"/><w:attachedTemplate ${R} r:id="rId7"/></w:p>`,
    ]) {
      expect(using(loads), loads).toBe('docx_external_link');
    }
    // The same id in another part is another relationship.
    const header = { name: 'word/header1.xml', data: wordml('hdr', `<w:p><w:drawing ${R} r:embed="rId7"/></w:p>`) };
    expect(docxCode(docx({ documentRels: link, extra: [header, { name: 'word/_rels/header1.xml.rels', data: rels(relationship('rId7', 'image', 'media/p.png')) }] }))).toBeUndefined();
    // LibreOffice follows this spelling too.
    expect(docxCode(docx({ documentRels: rels(relationship('rId7', 'image', 'https://x.example/p.png', 'external')) }))).toBe('docx_external_link');
  });

  it('refuses a document whose styles relationship readers may resolve differently, or that has several', () => {
    for (const styles of [relationship('rId1', 'styles', 'Estilos%20QA.xml'), relationship('rId1', 'styles', 'styles.xml') + relationship('rId2', 'styles', 'styles2.xml')]) {
      expect(docxCode(docx({ documentRels: rels(styles), extra: [{ name: 'word/styles.xml', data: wordml('styles', '') }] })), styles).toBe('docx_not_word');
    }
  });
});

describe('inspectText', () => {
  it('passes UTF-8 text and refuses other encodings or control characters', () => {
    expect(codeOf(() => inspectText(Buffer.from('Desviación 2026-041\r\n\tCAPA propuesta\n')))).toBeUndefined();
    expect(codeOf(() => inspectText(Buffer.from([0x44, 0xe9, 0x0a])))).toBe('text_not_utf8');
    expect(codeOf(() => inspectText(Buffer.from('texto\u0000oculto')))).toBe('text_not_utf8');
  });
});

describe('structuralCheck', () => {
  /** A field code of 98 MiB in few pieces, within every cap: joined, one string of 196 MiB, more than a small heap holds. */
  const heavy = () =>
    docx({ documentBody: `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>中${`${'x'.repeat(1_000_000)}<!---->`.repeat(98)}</w:instrText></w:r></w:p>` });

  it('refuses a file that makes V8 abort, for good, and goes on checking others', async () => {
    // Read here, or in a worker thread, this file would end the server, and the test runner with it.
    expect(await structuralCheck('docx', heavy(), undefined, { ...INSPECTION_LIMITS, memoryMb: 64 })).toBe('inspection_limits');
    expect(await structuralCheck('docx', heavy())).toBeUndefined();
    expect(await structuralCheck('pdf', pdf({ catalogExtra: '/OpenAction << /S /Launch >> ' }))).toBe('pdf_launch');
  }, 60_000);

  it('refuses for good a file that makes the check fail in a way it does not foresee', async () => {
    // No known file does it any more: bytes that are not bytes stand in for one.
    expect(await structuralCheck('pdf', { length: 1 } as Uint8Array)).toBe('inspection_limits');
  }, 60_000);

  it('throws, for the job to try again, when the check could not run: that says nothing of the file', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Too low a ceiling for Node itself to start.
    await expect(structuralCheck('pdf', pdf(), undefined, { ...INSPECTION_LIMITS, dataMb: 256 })).rejects.toMatchObject({ code: 'isolate_start_failed' });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  }, 60_000);

  it('reads small files that inflate to one huge name or target within its memory', async () => {
    const name = Buffer.concat([Buffer.from('/'), Buffer.alloc(99 * 1024 * 1024, '#41')]);
    const stream = Buffer.concat([Buffer.from('<< /Type /ObjStm /N 1 /First 5 /Filter /FlateDecode >>\nstream\n'), deflateSync(name), Buffer.from('\nendstream')]);
    expect(await structuralCheck('pdf', pdf({ objects: [stream] }))).toBeUndefined();
    expect(await structuralCheck('docx', docx({ rootRels: rels(`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${'a/'.repeat(45_000_000)}"/>`) }))).toBe('docx_not_word');
  }, 60_000);
});
