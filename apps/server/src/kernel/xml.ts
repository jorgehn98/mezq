/**
 * A minimal XML tokenizer for the parts of OOXML files (decision 0014, DOC-D8; the DOCX reader of T13
 * reuses it). It reads what Word, LibreOffice and Google Docs write and refuses the rest instead of
 * guessing: no DOCTYPE (so no declared entities), only the five predefined entities and numeric
 * character references, attribute values in quotes (a `>` inside one is text), elements that nest
 * and close in order. Element and attribute names are resolved to their namespace URI as XML
 * Namespaces 1.0 says (a prefix must be declared; an unprefixed attribute has no namespace), so a
 * reader asks for `(uri, local name)` and no prefix, chosen by whoever wrote the file, can stand in
 * for another. Everything here is linear in the input and holds only the open elements' scopes.
 */

export class XmlError extends Error {
  readonly code = 'xml_malformed';

  constructor() {
    super('xml_malformed');
    this.name = 'XmlError';
  }
}

/** An attribute with its namespace: `uri` is null for an unprefixed one, as the specification says. */
export interface XmlAttribute {
  name: string;
  uri: string | null;
  local: string;
  value: string;
}

export type XmlEvent =
  | { type: 'open'; name: string; uri: string | null; local: string; attributes: readonly XmlAttribute[]; selfClosing: boolean }
  | { type: 'close'; name: string }
  | { type: 'text'; text: string };

/** The value of the attribute `local` in namespace `uri` (null: unprefixed) of an element, if any. */
export const attributeOf = (event: Extract<XmlEvent, { type: 'open' }>, uri: string | null, local: string): string | undefined =>
  event.attributes.find((a) => a.uri === uri && a.local === local)?.value;

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const split = (name: string): [string, string] => {
  const colon = name.indexOf(':');
  return colon < 0 ? ['', name] : [name.slice(0, colon), name.slice(colon + 1)];
};

const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
// XML 1.0 (fifth edition), productions 4 and 4a: a custom XML part names its elements in any language.
const NAME_START = ':A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}\\u{200C}-\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}';
const NAME = new RegExp(`^[${NAME_START}][\\u{300}-\\u{36F}${NAME_START}\\-.0-9\\u{B7}\\u{203F}\\u{2040}]*$`, 'u');
// XML's white space (production 3), and no other: JavaScript's \s and trim() also take U+FEFF, which a
// name may hold, so `xmlns:w\uFEFF` would be read as `xmlns:w`.
const SPACE = /[ \t\r\n]/;
/** `text` without the white space at its end; a loop, because a regular expression is quadratic on long runs. */
const trimEnd = (text: string) => {
  let end = text.length;
  while (end > 0 && SPACE.test(text[end - 1] as string)) end--;
  return text.slice(0, end);
};
// The bytes were read as UTF-8, so a declaration may only name an encoding where ASCII bytes mean the same:
// a reader that honours UTF-7 (LibreOffice does) would find markup and field codes not seen here. UTF-16 is
// allowed because some tools write UTF-8 under that label, and without zero bytes it cannot be UTF-16.
const DECLARATION =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.\d\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])(?:utf-?8|utf-16|(?:us-)?ascii|iso-8859-\d+|windows-125\d)\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\3)?[ \t\r\n]*$/i;
const isBlank = (text: string) => /^[ \t\r\n]*$/.test(text);

/** Decodes the five predefined entities and numeric references; anything else is malformed. */
function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&([^;&\s]*);?/g, (match, ref: string) => {
    if (!match.endsWith(';')) throw new XmlError();
    // Own keys only: `&constructor;` is not an entity.
    if (Object.hasOwn(PREDEFINED, ref)) return PREDEFINED[ref] as string;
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
    while (at < source.length && SPACE.test(source[at] as string)) at++;
    if (at >= source.length) return attributes;
    const eq = source.indexOf('=', at);
    if (eq < 0) throw new XmlError();
    const name = trimEnd(source.slice(at, eq));
    if (!NAME.test(name) || attributes.has(name)) throw new XmlError();
    at = eq + 1;
    while (SPACE.test(source[at] ?? '')) at++;
    const quote = source[at];
    if (quote !== '"' && quote !== "'") throw new XmlError();
    const end = source.indexOf(quote, at + 1);
    if (end < 0) throw new XmlError();
    const raw = source.slice(at + 1, end);
    if (raw.includes('<')) throw new XmlError();
    attributes.set(name, decode(raw));
    at = end + 1;
    // Attributes are separated by white space.
    if (at < source.length && !SPACE.test(source[at] as string)) throw new XmlError();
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
 * XmlError on a DOCTYPE, a declared encoding where ASCII bytes may mean something else, an unknown
 * entity, an unquoted or repeated attribute, a tag left open or closed out of order, or text outside
 * the root element.
 */
export function* xmlEvents(xml: string): Generator<XmlEvent> {
  const open: string[] = [];
  // Namespace bindings in scope, one map per open element (prefix '' is the default namespace).
  const scopes: Map<string, string | null>[] = [new Map<string, string | null>([['xml', XML_NS], ['', null]])];
  const resolve = (prefix: string): string | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const bound = scopes[i]?.get(prefix);
      if (bound !== undefined) return bound;
    }
    // An undeclared prefix: the document is not namespace-well-formed.
    throw new XmlError();
  };
  let rootClosed = false;
  let at = 0;
  while (at < xml.length) {
    const lt = xml.indexOf('<', at);
    const text = xml.slice(at, lt < 0 ? xml.length : lt);
    if (text) {
      if (open.length === 0) {
        if (!isBlank(at === 0 ? text.replace(/^\ufeff/, '') : text)) throw new XmlError();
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
      if (/^<\?xml[ \t\r\n]/i.test(xml.slice(lt, lt + 6)) && !DECLARATION.test(xml.slice(lt, end))) throw new XmlError();
      at = end + 2;
    } else if (xml.startsWith('<!', lt)) {
      // DOCTYPE and its entity declarations: never read.
      throw new XmlError();
    } else if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt);
      if (end < 0) throw new XmlError();
      const name = trimEnd(xml.slice(lt + 2, end));
      if (open.pop() !== name) throw new XmlError();
      scopes.pop();
      if (open.length === 0) rootClosed = true;
      yield { type: 'close', name };
      at = end + 1;
    } else {
      const end = tagEnd(xml, lt + 1);
      let inner = xml.slice(lt + 1, end);
      const selfClosing = inner.endsWith('/');
      if (selfClosing) inner = inner.slice(0, -1);
      const name = /^[^ \t\r\n/>]*/.exec(inner)?.[0] ?? '';
      if (!NAME.test(name) || rootClosed) throw new XmlError();
      const raw = parseAttributes(inner.slice(name.length));
      if (inner.length > name.length && !SPACE.test(inner[name.length] as string)) throw new XmlError();
      // This element's declarations apply to its own name and attributes.
      const scope = new Map<string, string | null>();
      for (const [key, value] of raw) {
        if (key === 'xmlns') scope.set('', value === '' ? null : value);
        else if (key.startsWith('xmlns:')) {
          if (value === '') throw new XmlError();
          scope.set(key.slice(6), value);
        }
      }
      scopes.push(scope);
      const [prefix, local] = split(name);
      const attributes: XmlAttribute[] = [];
      const seen = new Set<string>();
      for (const [key, value] of raw) {
        const [p, l] = split(key);
        const uri = key === 'xmlns' || p === 'xmlns' ? XMLNS_NS : p === '' ? null : resolve(p);
        // Two names for one (namespace, local name) pair: the same attribute twice.
        const id = `${uri ?? ''} ${l}`;
        if (seen.has(id)) throw new XmlError();
        seen.add(id);
        attributes.push({ name: key, uri, local: l, value });
      }
      yield { type: 'open', name, uri: resolve(prefix), local, attributes, selfClosing };
      if (selfClosing) {
        scopes.pop();
        yield { type: 'close', name };
        if (open.length === 0) rootClosed = true;
      } else open.push(name);
      at = end + 1;
    }
  }
  if (open.length > 0 || !rootClosed) throw new XmlError();
}