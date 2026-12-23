import type { ZipArchive } from './files.ts';
import { attributeOf, XmlError, xmlEvents, type XmlAttribute } from './xml.ts';

/**
 * How an OOXML package names its parts (ECMA-376 Part 2): by relationships, never by a fixed path. The
 * structural check (DOC-D8) and the DOCX reader find the main part here, so both read the document
 * that Word and LibreOffice open.
 */

const RELATIONSHIPS = 'http://schemas.openxmlformats.org/package/2006/relationships';
/** The transitional and strict namespaces of relationship types, and of the attributes that use one by its id. */
const OFFICE = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'];
const isType = (type: string, local: string) => OFFICE.some((base) => type === `${base}/${local}`);
/** Whether an attribute holds a relationship's id: r:id, r:embed, r:link, r:pict…, or VML's o:relid. */
export const isRelationshipId = ({ uri, local }: XmlAttribute) =>
  uri !== null && (OFFICE.includes(uri) || (uri === 'urn:schemas-microsoft-com:office:office' && local === 'relid'));

export interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

/**
 * The relationships of a .rels part, decoded and in its order. Its target is outside the package under
 * any TargetMode but Internal: LibreOffice also follows `external`. Throws XmlError on a part it cannot read.
 */
export function* relationshipsOf(xml: string): Generator<Relationship> {
  for (const event of xmlEvents(xml)) {
    // The package reads the unprefixed attributes of a Relationship in its namespace.
    if (event.type !== 'open' || event.uri !== RELATIONSHIPS || event.local !== 'Relationship') continue;
    const value = (name: string) => attributeOf(event, null, name)?.trim();
    yield { id: value('Id') ?? '', type: value('Type') ?? '', target: attributeOf(event, null, 'Target') ?? '', external: !/^internal$/i.test(value('TargetMode') ?? 'Internal') };
  }
}

/**
 * The part a relationship of the part `source` targets, lower-cased (openZip compares names without
 * case), or undefined for a target readers may resolve differently: with escapes, a scheme, a query, a
 * fragment, white space, empty segments or a way out of the package.
 */
function targetPart(source: string, target: string): string | undefined {
  // No part of a ZIP has a longer name; splitting a huge target could exhaust the task's heap.
  if (target.length > 0xffff || /[%?#\\:\s]/.test(target)) return undefined;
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
  /** Undefined without a relationship: a reader then shows no automatic number. */
  numbering: string | undefined;
}

/**
 * The main part of a package, the target of the one officeDocument relationship of `_rels/.rels`, and
 * its styles and numbering, the targets of its one relationship of each. Undefined when the main part has none or does
 * not exist, and when any of them has several relationships or a target readers may resolve differently: which
 * part they open cannot be told. A main part with no relationship to its styles gets the usual
 * `word/styles.xml`, which may not exist: they only decide which paragraphs are headings.
 */
export function wordParts(archive: ZipArchive): WordParts | undefined {
  const names = new Map(archive.entries.map((e) => [e.name.toLowerCase(), e.name]));
  /** The target of the only relationship of `source` that passes `test`: null without one, undefined when it cannot be told. */
  const targetOf = (source: string, test: (r: Relationship) => boolean): string | null | undefined => {
    const rels = names.get(source.replace(/[^/]*$/, (file) => `_rels/${file}.rels`));
    let found: Relationship | undefined;
    for (const r of rels === undefined ? [] : relationshipsOf(archive.read(rels).toString('utf8'))) {
      if (!test(r)) continue;
      if (found) return undefined;
      found = r;
    }
    if (!found) return null;
    return found.external ? undefined : targetPart(source, found.target);
  };
  try {
    // A look-alike type counts, so that it makes two with the real one.
    const main = targetOf('', (r) => /\/officeDocument$/i.test(r.type));
    if (!main || !names.has(main)) return undefined;
    const styles = targetOf(main, (r) => isType(r.type, 'styles'));
    const numbering = targetOf(main, (r) => isType(r.type, 'numbering'));
    if (styles === undefined || numbering === undefined) return undefined;
    return { main, styles: styles ?? 'word/styles.xml', numbering: numbering ?? undefined };
  } catch (error) {
    if (error instanceof XmlError) return undefined;
    throw error;
  }
}
