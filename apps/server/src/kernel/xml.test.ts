import { describe, expect, it } from 'vitest';
import { localName, XmlError, xmlEvents } from './xml.ts';

const events = (xml: string) => [...xmlEvents(xml)];
const fails = (xml: string) => expect(() => events(xml), xml).toThrow(XmlError);

describe('xmlEvents', () => {
  it('reads elements, attributes in either quote, a > inside a value, and any namespace prefix', () => {
    const read = events(`<?xml version="1.0"?>\n<r:Rels xmlns:r="x"><r:Rel Id='a' Target="a>b" Mode="Exte&#114;n&#x61;l"/><!-- c --><t>x &amp; y<![CDATA[<z>]]></t></r:Rels>`);
    expect(read).toEqual([
      { type: 'open', name: 'r:Rels', attributes: new Map([['xmlns:r', 'x']]), selfClosing: false },
      { type: 'open', name: 'r:Rel', attributes: new Map([['Id', 'a'], ['Target', 'a>b'], ['Mode', 'External']]), selfClosing: true },
      { type: 'close', name: 'r:Rel' },
      { type: 'open', name: 't', attributes: new Map(), selfClosing: false },
      { type: 'text', text: 'x & y' },
      { type: 'text', text: '<z>' },
      { type: 'close', name: 't' },
      { type: 'close', name: 'r:Rels' },
    ]);
    expect(localName('w:instrText')).toBe('instrText');
    expect(localName('instrText')).toBe('instrText');
  });

  it('refuses DOCTYPE and declared entities, unknown entities and character references outside XML', () => {
    fails('<!DOCTYPE r [<!ENTITY e "DDE">]><r>&e;</r>');
    fails('<r>&nbsp;</r>');
    fails('<r>&#0;</r>');
    fails('<r>&#xD800;</r>');
    fails('<r a="&amp"/>');
  });

  it('refuses what is not well formed', () => {
    for (const xml of ['<r><a></r>', '<r>', '<r a=b/>', '<r a="1" a="2"/>', '<r a="1"b="2"/>', '<r/><s/>', 'text<r/>', '<r a="x', '<r a="<"/>', '']) fails(xml);
  });
});