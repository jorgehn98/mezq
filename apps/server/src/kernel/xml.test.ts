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
});