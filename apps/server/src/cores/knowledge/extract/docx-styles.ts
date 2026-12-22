import type { XmlEvent } from '../../../kernel/xml.ts';
import { isOn, wordAttr, wordCount, wordElements, type Open } from './docx-xml.ts';

/** The properties of a run that change what its text says, set on the run itself or by a style. */
export interface RunProperties {
  /** Its character style (`w:rStyle`). */
  style?: string;
  vanish?: boolean;
  /** `w:vertAlign`: superscript, subscript or baseline. */
  vertical?: string;
  /** Font of its ASCII characters and of the rest; '' when the document's theme gives it. */
  ascii?: string;
  other?: string;
}

/** Takes a property of `w:rPr` into `run`, when it is one of those. */
export function takeRunProperty(run: RunProperties, event: Open): void {
  switch (event.local) {
    case 'rStyle':
      run.style = wordAttr(event, 'val');
      break;
    case 'vanish':
      run.vanish = isOn(event);
      break;
    case 'vertAlign':
      run.vertical = wordAttr(event, 'val');
      break;
    case 'rFonts': {
      const font = (name: string) => (wordAttr(event, `${name}Theme`) === undefined ? wordAttr(event, name) : '');
      run.ascii = font('ascii') ?? run.ascii;
      run.other = font('hAnsi') ?? run.other;
      break;
    }
  }
}

interface Style {
  name?: string;
  basedOn?: string;
  outline?: number;
  numId?: number;
  ilvl?: number;
  run: RunProperties;
}

/** The numbering a paragraph's style gives it. `style` is the one of its chain that names the list. */
export interface StyleNumbering {
  numId?: number;
  ilvl?: number;
  style?: string;
}

/** The styles of a document, each with what it inherits (`w:basedOn`), the nearest value first. */
export class Styles {
  readonly #styles = new Map<string, Style>();
  readonly #chains = new Map<string, readonly { id: string; style: Style }[]>();
  /** The style of a paragraph that names none. */
  #default: string | undefined;

  constructor(events: Iterable<XmlEvent>) {
    let current: Style = { run: {} };
    for (const { event, path } of wordElements(events)) {
      if (path === 'styles/style') {
        const id = wordAttr(event, 'styleId');
        current = { run: {} };
        if (id === undefined) continue;
        this.#styles.set(id, current);
        if (wordAttr(event, 'type') === 'paragraph' && /^(?:1|true|on)$/i.test(wordAttr(event, 'default') ?? '')) this.#default = id;
      } else if (path === 'styles/style/name') current.name = wordAttr(event, 'val');
      else if (path === 'styles/style/basedOn') current.basedOn = wordAttr(event, 'val');
      else if (path === 'styles/style/pPr/outlineLvl') current.outline = wordCount(event);
      else if (path === 'style/pPr/numPr/numId') current.numId = wordCount(event);
      else if (path === 'style/pPr/numPr/ilvl') current.ilvl = wordCount(event);
      else if (path === `styles/style/rPr/${event.local}`) takeRunProperty(current.run, event);
    }
  }

  /** A style and those it is based on, nearest first; the default paragraph style's when a paragraph names none. */
  #chain(id: string | undefined): readonly { id: string; style: Style }[] {
    if (id === undefined) return [];
    const known = this.#chains.get(id);
    if (known) return known;
    const chain: { id: string; style: Style }[] = [];
    const seen = new Set<string>();
    for (let at: string | undefined = id; at !== undefined && !seen.has(at); ) {
      const style = this.#styles.get(at);
      if (!style) break;
      seen.add(at);
      chain.push({ id: at, style });
      at = style.basedOn;
    }
    this.#chains.set(id, chain);
    return chain;
  }

  #ofParagraph(id: string | undefined) {
    return this.#chain(id !== undefined && this.#styles.has(id) ? id : this.#default);
  }

  /**
   * Heading level of a paragraph style (1 is the top): its own `w:outlineLvl` (0-based, 9 is body
   * text), else its built-in name (`heading N`, which Word stores in English whatever the language,
   * or `Title`), else its parent's.
   */
  heading(id: string | undefined): number | undefined {
    for (const { style } of this.#ofParagraph(id)) {
      if (style.outline !== undefined) return headingOf(style.outline);
      const named = /^heading ([1-9])$/i.exec(style.name ?? '');
      if (named) return Number(named[1]);
      if (/^title$/i.test(style.name ?? '')) return 1;
    }
    return undefined;
  }

  /** The list and level a paragraph style gives, each from the nearest style that sets it. */
  numbering(id: string | undefined): StyleNumbering {
    const chain = this.#ofParagraph(id);
    const named = chain.find((c) => c.style.numId !== undefined);
    return { numId: named?.style.numId, style: named?.id, ilvl: chain.find((c) => c.style.ilvl !== undefined)?.style.ilvl };
  }

  /**
   * A run's properties as shown: its own, else its character style's, else its paragraph style's.
   * Hidden text is a toggle: a paragraph style and a character style that both hide cancel out.
   */
  run(paragraph: string | undefined, own: RunProperties): Omit<RunProperties, 'style'> {
    const inChain = <K extends keyof RunProperties>(chain: readonly { style: Style }[], key: K) => chain.find((c) => c.style.run[key] !== undefined)?.style.run[key];
    const character = this.#chain(own.style);
    const block = this.#ofParagraph(paragraph);
    const nearest = <K extends 'vertical' | 'ascii' | 'other'>(key: K) => own[key] ?? inChain(character, key) ?? inChain(block, key);
    return {
      vanish: own.vanish ?? (inChain(character, 'vanish') ?? false) !== (inChain(block, 'vanish') ?? false),
      vertical: nearest('vertical'),
      ascii: nearest('ascii'),
      other: nearest('other'),
    };
  }
}

/** The heading level (1 is the top) of a `w:outlineLvl`, or undefined for body text. */
export const headingOf = (outline: number): number | undefined => (outline < 9 ? outline + 1 : undefined);