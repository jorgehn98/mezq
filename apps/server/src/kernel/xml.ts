/**
 * A minimal XML tokenizer for the parts of OOXML files (decision 0014, DOC-D8; the DOCX reader of T13
 * reuses it). It reads what Word, LibreOffice and Google Docs write and refuses the rest instead of
 * guessing: no DOCTYPE (so no declared entities), only the five predefined entities and numeric
 * character references, attribute values in quotes (a `>` inside one is text), elements that nest
 * and close in order. Names keep their prefix; `localName` drops it, so any namespace prefix reads
 * the same. Everything here is linear in the input and holds only the open elements' names.
 */

export class XmlError extends Error {
  readonly code = 'xml_malformed';

  constructor() {
    super('xml_malformed');
    this.name = 'XmlError';
  }
}

export type XmlEvent =
  | { type: 'open'; name: string; attributes: ReadonlyMap<string, string>; selfClosing: boolean }
  | { type: 'close'; name: string }
  | { type: 'text'; text: string };

/** The name without its namespace prefix: `w:instrText` and `x:instrText` are both `instrText`. */
export const localName = (name: string) => name.slice(name.indexOf(':') + 1);

const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
// XML 1.0 names, kept to what OOXML uses: letters, digits and `_:.-`, starting with a letter, `_` or `:`.
const NAME = /^[A-Za-z_:][\w:.-]*$/;

/** Decodes the five predefined entities and numeric references; anything else is malformed. */
function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&([^;&\s]*);?/g, (match, ref: string) => {
    if (!match.endsWith(';')) throw new XmlError();
    if (ref in PREDEFINED) return PREDEFINED[ref] as string;
    const code = /^#x([0-9A-Fa-f]{1,6})$/.exec(ref)?.[1] ?? /^#([0-9]{1,7})$/.exec(ref)?.[1];
    if (code === undefined) throw new XmlError();
    const point = ref[1] === 'x' ? parseInt(code, 16) : parseInt(code, 10);
    // XML 1.0 characters: no controls other than tab and line breaks, no surrogates, nothing past U+10FFFF.
    const allowed = point === 9 || point === 10 || point === 13 || (point >= 0x20 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) || (point >= 0x10000 && point <= 0x10ffff);
    if (!allowed) throw new XmlError();
    return String.fromCodePoint(point);
  });
}

function parseAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  let at = 0;
  for (;;) {
    while (at < source.length && /\s/.test(source[at] as string)) at++;
    if (at >= source.length) return attributes;
    const eq = source.indexOf('=', at);
    if (eq < 0) throw new XmlError();
    const name = source.slice(at, eq).trim();
    if (!NAME.test(name) || attributes.has(name)) throw new XmlError();
    at = eq + 1;
    while (/\s/.test(source[at] ?? '')) at++;
    const quote = source[at];
    if (quote !== '"' && quote !== "'") throw new XmlError();
    const end = source.indexOf(quote, at + 1);
    if (end < 0) throw new XmlError();
    const raw = source.slice(at + 1, end);
    if (raw.includes('<')) throw new XmlError();
    attributes.set(name, decode(raw));
    at = end + 1;
    // Attributes are separated by white space.
    if (at < source.length && !/\s/.test(source[at] as string)) throw new XmlError();
  }
}

/** The end of a tag that opens at `from`: the first `>` outside a quoted attribute value. */
function tagEnd(xml: string, from: number): number {
  let quote: string | undefined;
  for (let at = from; at < xml.length; at++) {
    const c = xml[at];
    if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return at;
  }
  throw new XmlError();
}

/**
 * The events of `xml` in document order: elements opening and closing, and their decoded text
 * (CDATA included). Comments, processing instructions and the XML declaration are skipped. Throws
 * XmlError on a DOCTYPE, an unknown entity, an unquoted or repeated attribute, a tag left open or
 * closed out of order, or text outside the root element.
 */
export function* xmlEvents(xml: string): Generator<XmlEvent> {
  const open: string[] = [];
  let rootClosed = false;
  let at = 0;
  while (at < xml.length) {
    const lt = xml.indexOf('<', at);
    const text = xml.slice(at, lt < 0 ? xml.length : lt);
    if (text) {
      if (open.length === 0) {
        if (text.trim() !== '' && !(at === 0 && text.trim() === '﻿')) throw new XmlError();
      } else yield { type: 'text', text: decode(text) };
    }
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError();
      at = end + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0 || open.length === 0) throw new XmlError();
      yield { type: 'text', text: xml.slice(lt + 9, end) };
      at = end + 3;
    } else if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError();
      at = end + 2;
    } else if (xml.startsWith('<!', lt)) {
      // DOCTYPE and its entity declarations: never read.
      throw new XmlError();
    } else if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt);
      if (end < 0) throw new XmlError();
      const name = xml.slice(lt + 2, end).trim();
      if (open.pop() !== name) throw new XmlError();
      if (open.length === 0) rootClosed = true;
      yield { type: 'close', name };
      at = end + 1;
    } else {
      const end = tagEnd(xml, lt + 1);
      let inner = xml.slice(lt + 1, end);
      const selfClosing = inner.endsWith('/');
      if (selfClosing) inner = inner.slice(0, -1);
      const name = /^[^\s/>]*/.exec(inner)?.[0] ?? '';
      if (!NAME.test(name) || rootClosed) throw new XmlError();
      const attributes = parseAttributes(inner.slice(name.length));
      if (inner.length > name.length && !/\s/.test(inner[name.length] as string)) throw new XmlError();
      yield { type: 'open', name, attributes, selfClosing };
      if (selfClosing) {
        yield { type: 'close', name };
        if (open.length === 0) rootClosed = true;
      } else open.push(name);
      at = end + 1;
    }
  }
  if (open.length > 0 || !rootClosed) throw new XmlError();
}