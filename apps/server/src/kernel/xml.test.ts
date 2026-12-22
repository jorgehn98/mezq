import { describe, expect, it } from 'vitest';
import { attributeOf, XmlError, xmlEvents, type XmlEvent } from './xml.ts';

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
});