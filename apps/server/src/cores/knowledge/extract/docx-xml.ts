import type { XmlEvent } from '../../../kernel/xml.ts';

/** What the readers of a DOCX's parts (its text, its styles, its numbering) share about WordprocessingML. */

const WORDML = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
export const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

export type Open = Extract<XmlEvent, { type: 'open' }>;
export const isWord = (event: { uri: string | null }) => event.uri !== null && WORDML.has(event.uri);
export const wordAttr = (event: Open, local: string) => event.attributes.find((a) => a.local === local && a.uri !== null && WORDML.has(a.uri))?.value;
/** `w:val` of an on/off property: absent, `1`, `true` or `on` is on. */
export const isOn = (event: Open) => !/^(?:0|false|off)$/i.test(wordAttr(event, 'val') ?? 'true');
/** `w:val` of a property that counts, or undefined when it is not a whole number from 0. */
export const wordCount = (event: Open) => {
  const value = wordAttr(event, 'val');
  return value !== undefined && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
};

/**
 * The Word elements of a part of properties, each with its last four names (`style/pPr/numPr/numId`),
 * so a reader takes a property only where it applies: the previous properties a tracked change keeps
 * (`w:pPrChange`) hold the same elements one level deeper. The fallback of `mc:AlternateContent` is
 * skipped, and its chosen branch reads as if it were not wrapped.
 */
export function* wordElements(events: Iterable<XmlEvent>): Generator<{ event: Open; path: string }> {
  const names: string[] = [];
  const uris: (string | null)[] = [];
  let fallback = 0;
  for (const event of events) {
    if (event.type === 'open') {
      uris.push(event.uri);
      if (event.uri === MC) {
        if (event.local === 'Fallback') fallback++;
        uris[uris.length - 1] = `${MC}#${event.local}`;
        continue;
      }
      names.push(event.local);
      if (fallback === 0 && isWord(event)) yield { event, path: names.slice(-4).join('/') };
    } else if (event.type === 'close') {
      const uri = uris.pop();
      if (uri === `${MC}#Fallback`) fallback--;
      if (!uri?.startsWith(`${MC}#`)) names.pop();
    }
  }
}