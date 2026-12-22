import type { ZipArchive } from './files.ts';
import { attributeOf, XmlError, xmlEvents } from './xml.ts';

/**
 * How an OOXML package names its parts (ECMA-376 Part 2): by relationships, never by a fixed path. The
 * structural check (DOC-D8) and the DOCX reader find the main part here, so both read the document
 * that Word and LibreOffice open.
 */

const RELATIONSHIPS = 'http://schemas.openxmlformats.org/package/2006/relationships';
/** The relationship types of the transitional and the strict namespaces. */
const TYPES = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships/', 'http://purl.oclc.org/ooxml/officeDocument/relationships/'];
const isType = (type: string, local: string) => TYPES.some((base) => type === base + local);

export interface Relationship {
  type: string;
  target: string;
  external: boolean;
}

/** The relationships of a .rels part, decoded and in its order. Throws XmlError on one it cannot read. */
export function relationshipsOf(xml: string): Relationship[] {
  const found: Relationship[] = [];
  for (const event of xmlEvents(xml)) {
    // The package reads the unprefixed attributes of a Relationship in its namespace.
    if (event.type !== 'open' || event.uri !== RELATIONSHIPS || event.local !== 'Relationship') continue;
    const value = (name: string) => attributeOf(event, null, name) ?? '';
    found.push({ type: value('Type').trim(), target: value('Target'), external: value('TargetMode').trim() === 'External' });
  }
  return found;
}

/**
 * The part a relationship of the part `source` targets, lower-cased (openZip compares names without
 * case), or undefined for a target readers may resolve differently: with escapes, a scheme, a query, a
 * fragment, white space, empty segments or a way out of the package.
 */
function targetPart(source: string, target: string): string | undefined {
  if (/[%?#\\:\s]/.test(target)) return undefined;
  const absolute = target.startsWith('/');
  const path = absolute ? [] : source.split('/').slice(0, -1);
  for (const segment of (absolute ? target.slice(1) : target).split('/')) {
    if (segment === '' || (segment === '..' && path.length === 0)) return undefined;
    if (segment === '..') path.pop();
    else if (segment !== '.') path.push(segment);
  }
  return path.join('/').toLowerCase();
}

/** The names of the parts that hold a Word document, lower-cased. */
export interface WordParts {
  main: string;
  styles: string;
}

/**
 * The main part of a package, the target of the one officeDocument relationship of `_rels/.rels`, and
 * its styles. Undefined when there is none, more than one (readers may choose differently), or one
 * that does not lead to a part of the package. Styles only decide which paragraphs are headings, so
 * without a relationship to them the usual `word/styles.xml` is named, which may not exist.
 */
export function wordParts(archive: ZipArchive): WordParts | undefined {
  const names = new Map(archive.entries.map((e) => [e.name.toLowerCase(), e.name]));
  const relationships = (part: string) => {
    const name = names.get(part);
    return name === undefined ? [] : relationshipsOf(archive.read(name).toString('utf8'));
  };
  try {
    const roots = relationships('_rels/.rels').filter((r) => /\/officeDocument$/i.test(r.type));
    const root = roots[0];
    if (roots.length !== 1 || !root || root.external || !isType(root.type, 'officeDocument')) return undefined;
    const main = targetPart('', root.target);
    if (main === undefined || !names.has(main)) return undefined;
    const styles = relationships(main.replace(/[^/]*$/, (file) => `_rels/${file}.rels`)).find((r) => isType(r.type, 'styles') && !r.external);
    return { main, styles: (styles && targetPart(main, styles.target)) ?? 'word/styles.xml' };
  } catch (error) {
    if (error instanceof XmlError) return undefined;
    throw error;
  }
}
