import { describe, expect, it } from 'vitest';
import { attributeOf, isSvg, XmlError, xmlEvents, type XmlEvent } from './xml.ts';

const events = (xml: string) => [...xmlEvents(xml)];
const fails = (xml: string) => expect(() => events(xml), xml).toThrow(XmlError);
const opened = (xml: string) => events(xml).filter((e): e is Extract<XmlEvent, { type: 'open' }> => e.type === 'open');

describe('xmlEvents', () => {
  it('reads elements, attributes in either quote, a > inside a value, entities, CDATA and comments', () => {
    const read = events(`<?xml version="1.0"?>\n<r:Rels xmlns:r="urn:r"><r:Rel Id='a' Target="a>b" Mode="Exte&#114;n&#x61;l"/><!-- c --><t>x &amp; y<![CDATA[<z>]]></t></r:Rels>`);
    expect(read.map((e) => (e.type === 'open' ? [e.type, e.uri, e.local, e.attributes.map((a) => [a.uri, a.local, a.value])] : e.type === 'close' ? [e.type, e.name] : [e.type, e.text]))).toEqual([
      ['open', 'urn:r', 'Rels', [['http://www.w3.org/2000/xmlns/', 'r', 'urn:r']]],
      ['open', 'urn:r', 'Rel', [[null, 'Id', 'a'], [null, 'Target', 'a>b'], [null, 'Mode', 'External']]],
      ['close', 'r:Rel'],
      ['open', null, 't', []],
      ['text', 'x & y'],
      ['text', '<z>'],
      ['close', 't'],
      ['close', 'r:Rels'],
    ]);
  });

  it('resolves names by namespace URI, not by prefix or by the first local name', () => {
    const [root, child] = opened('<a:r xmlns:a="urn:one" xmlns="urn:default"><b:x xmlns:b="urn:one" xmlns:c="urn:two" c:mode="no" mode="yes"/></a:r>');
    expect([root?.uri, root?.local]).toEqual(['urn:one', 'r']);
    // Another prefix for the same URI is the same element; same local name, other namespaces, other attributes.
    expect([child?.uri, child?.local]).toEqual(['urn:one', 'x']);
    expect(attributeOf(child as Extract<XmlEvent, { type: 'open' }>, null, 'mode')).toBe('yes');
    expect(attributeOf(child as Extract<XmlEvent, { type: 'open' }>, 'urn:two', 'mode')).toBe('no');
    // The default namespace applies to elements, never to attributes.
    expect(opened('<r xmlns="urn:d" k="v"/>')[0]).toMatchObject({ uri: 'urn:d', attributes: [{ name: 'xmlns' }, { uri: null, local: 'k' }] });
  });

  it('refuses DOCTYPE and declared entities, unknown entities, inherited names and characters outside XML', () => {
    fails('<!DOCTYPE r [<!ENTITY e "DDE">]><r>&e;</r>');
    for (const entity of ['nbsp', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) fails(`<r>&${entity};</r>`);
    fails('<r>&#0;</r>');
    fails('<r>&#xD800;</r>');
    fails('<r a="&amp"/>');
  });

  it('refuses what is not well formed, namespaces included', () => {
    for (const xml of ['<r><a></r>', '<r>', '<r a=b/>', '<r a="1" a="2"/>', '<r a="1"b="2"/>', '<r/><s/>', 'text<r/>', '<r a="x', '<r a="<"/>', '', '<p:r/>', '<r q:a="1"/>', '<r xmlns:p=""/>', '<r xmlns:a="urn:x" xmlns:b="urn:x" a:k="1" b:k="2"/>']) fails(xml);
  });

  it('reads names in any alphabet, as XML 1.0 defines them, and refuses what is not a name', () => {
    const [root, child] = opened('<Código año="2026"><ñ:名前 xmlns:ñ="urn:ñ" a·b="1"/></Código>');
    expect([root?.local, attributeOf(root as Extract<XmlEvent, { type: 'open' }>, null, 'año')]).toEqual(['Código', '2026']);
    expect([child?.uri, child?.local]).toEqual(['urn:ñ', '名前']);
    // The accent as a combining character of its own, and a letter outside the basic plane.
    expect(opened('<Co\u0301digo/>')[0]?.local).toBe('Co\u0301digo');
    expect(opened('<\u{20000}/>')[0]?.local).toBe('\u{20000}');
    for (const xml of ['<1a/>', '<×a/>', '<·a/>', '<\u0301a/>', '<a÷/>', '<r ×="1"/>', '<\ud840/>']) fails(xml);
  });

  it('refuses a name longer than any real one before matching it, which would exhaust V8’s stack', () => {
    expect(opened(`<${'ñ'.repeat(1000)}/>`)).toHaveLength(1);
    fails(`<${'ñ'.repeat(1001)}/>`);
    const long = 'ñ'.repeat(20 * 1024 * 1024);
    for (const xml of [`<${long}/>`, `<r ${long}="1"/>`]) expect(() => events(xml)).toThrow(XmlError);
  });

  it('separates with XML’s white space only: any other space is part of a name or malformed', () => {
    // U+FEFF may be in a name: this binds the prefix «w\ufeff», not «w».
    expect(opened('<w:r xmlns:w="urn:w"><w:p xmlns:w\ufeff="urn:decoy"/></w:r>')[1]?.uri).toBe('urn:w');
    for (const xml of ['<r\u00a0a="1"/>', '<r a\u00a0="1"/>', '<r a="1"\u2028b="2"/>', '\u00a0<r/>', '<r></r\u3000>']) fails(xml);
    expect(opened('\ufeff\r\n<r\ta = "1"\n/>\n')[0]?.attributes[0]?.value).toBe('1');
  });

  it('refuses a declared encoding under which a reader would find other text in the same bytes', () => {
    for (const declared of ['encoding="UTF-7"', "encoding='shift_jis'", 'encoding = "utf-7" standalone="yes"', 'encoding=""']) fails(`<?xml version="1.0" ${declared}?><r/>`);
    fails(`<?xml version=" encoding='UTF-7'" encoding="UTF-8"?><r/>`);
    for (const declared of ['', ' encoding="utf-8"', ` encoding='UTF-8' standalone='no' `, '\n encoding="ISO-8859-1"', ' encoding="Windows-1252"', ' encoding="utf-16"', ' standalone="yes"']) {
      expect(opened(`<?xml version="1.0"${declared}?>\r\n<r/>`), declared).toHaveLength(1);
    }
    expect(opened('<?xml-stylesheet href="a.xsl"?><r/>')).toHaveLength(1);
  });

  it('refuses text outside ASCII under a declared encoding that would read it otherwise', () => {
    for (const declared of ['windows-1252', 'ISO-8859-1', 'us-ascii']) {
      fails(`<?xml version="1.0" encoding="${declared}"?><r>5 µg</r>`);
      expect(opened(`<?xml version="1.0" encoding="${declared}"?><r>5 &#181;g</r>`)).toHaveLength(1);
    }
    for (const declared of ['', ' encoding="UTF-8"', ' encoding="utf-16"']) expect(opened(`<?xml version="1.0"${declared}?><r>5 µg</r>`)).toHaveLength(1);
  });

  it('refuses elements nested past 1000 levels, and restores the bindings of each level it leaves', () => {
    const nested = (levels: number) => '<a>'.repeat(levels) + '</a>'.repeat(levels);
    expect(opened(nested(1000))).toHaveLength(1000);
    fails(nested(1001));
    const uris = opened('<p:r xmlns:p="urn:1" xmlns="urn:d"><p:a xmlns:p="urn:2"/><p:b/><c xmlns=""><d/></c><e/></p:r>').map((e) => e.uri);
    expect(uris).toEqual(['urn:1', 'urn:2', 'urn:1', null, null, 'urn:d']);
    fails('<r><a xmlns:p="urn:1"/><p:b/></r>');
  });

  it('refuses more attributes in an element, or references in one text or value, than any real document has', () => {
    const attributes = (n: number) => `<r ${Array.from({ length: n }, (_, i) => `a${i}=""`).join(' ')}/>`;
    expect(opened(attributes(10_000))[0]?.attributes).toHaveLength(10_000);
    fails(attributes(10_001));
    expect(events(`<r>${'&lt;'.repeat(1_000_000)}</r>`)).toHaveLength(3);
    expect(() => events(`<r>${'&lt;'.repeat(1_000_001)}</r>`)).toThrow(XmlError);
    expect(() => events(`<r a="${'&lt;'.repeat(1_000_001)}"/>`)).toThrow(XmlError);
  });
});

describe('isSvg', () => {
  it('tells an SVG by its root element, after what drawing programs write before it', () => {
    for (const xml of [
      '<svg/>',
      '\ufeff<?xml version="1.0" encoding="utf-8"?>\r\n<!-- Generator: Adobe Illustrator -->\r\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\r\n\t<!ENTITY ns_svg "http://www.w3.org/2000/svg">\r\n]>\r\n<svg xmlns="&ns_svg;">',
      '<?xml version="1.0" standalone="no"?><!DOCTYPE svg><svg:svg xmlns:svg="http://www.w3.org/2000/svg">',
    ]) expect(isSvg(xml), xml).toBe(true);
    for (const xml of [
      '<w:hdr/>',
      '<!DOCTYPE svg><w:hdr/>',
      '<!-- a --><w:hdr/><!-- b --><svg/>',
      '<!DOCTYPE svg [<!ENTITY a "]><svg>">]><w:hdr/>',
      '<!DOCTYPE svg [<!ATTLIST svg x CDATA "y">]><svg/>',
      '<?xml version="1.0" encoding="UTF-7"?><!-- --+AD4-<w:hdr/> --><svg/>',
      `<!--${' '.repeat(70_000)}--><svg/>`,
      '<svgx/>',
    ]) expect(isSvg(xml), xml.slice(0, 80)).toBe(false);
  });
});
