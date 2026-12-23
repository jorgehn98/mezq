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

/** The numbering a paragraph's style gives it. `style` is the one, of those it inherits, that names the list. */
export interface StyleNumbering {
  numId?: number;
  ilvl?: number;
  style?: string;
}

interface Style extends StyleNumbering {
  name?: string;
  basedOn?: string;
  outline?: number;
  run: RunProperties;
}

/** A style with what it inherits. `heading` is null for one that says it is body text. */
interface Resolved extends StyleNumbering {
  heading?: number | null;
  run: RunProperties;
}

/** The styles of a document, each with what it inherits (`w:basedOn`), the nearest value first. */
export class Styles {
  readonly #styles = new Map<string, Style>();
  readonly #resolved = new Map<string, Resolved>();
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

  /** A style with what it inherits, the nearest value first; each is worked out once. */
  #resolve(id: string | undefined): Resolved {
    const pending: [string, Style][] = [];
    const seen = new Set<string>();
    let at = id;
    let result: Resolved = { run: {} };
    while (at !== undefined && !seen.has(at)) {
      const known = this.#resolved.get(at);
      const style = this.#styles.get(at);
      if (known) result = known;
      if (known || !style) break;
      seen.add(at);
      pending.push([at, style]);
      at = style.basedOn;
    }
    for (const [name, style] of pending.reverse()) {
      const list = style.numId === undefined ? result : { numId: style.numId, style: name };
      const { run } = result;
      result = {
        heading: headingOfStyle(style) ?? (style.outline === undefined ? result.heading : null),
        numId: list.numId,
        style: list.style,
        ilvl: style.ilvl ?? result.ilvl,
        run: {
          vanish: style.run.vanish ?? run.vanish,
          vertical: style.run.vertical ?? run.vertical,
          ascii: style.run.ascii ?? run.ascii,
          other: style.run.other ?? run.other,
        },
      };
      this.#resolved.set(name, result);
    }
    return result;
  }

  #ofParagraph(id: string | undefined): Resolved {
    return this.#resolve(id !== undefined && this.#styles.has(id) ? id : this.#default);
  }

  /** Heading level of a paragraph style (1 is the top), its own or inherited. */
  heading(id: string | undefined): number | undefined {
    return this.#ofParagraph(id).heading ?? undefined;
  }

  /** The list and level a paragraph style gives, each from the nearest style that sets it. */
  numbering(id: string | undefined): StyleNumbering {
    return this.#ofParagraph(id);
  }

  /**
   * A run's properties as shown: its own, else its character style's, else its paragraph style's.
   * Hidden text is a toggle: a paragraph style and a character style that both hide cancel out.
   */
  run(paragraph: string | undefined, own: RunProperties): Omit<RunProperties, 'style'> {
    const character = this.#resolve(own.style).run;
    const block = this.#ofParagraph(paragraph).run;
    return {
      vanish: own.vanish ?? (character.vanish ?? false) !== (block.vanish ?? false),
      vertical: own.vertical ?? character.vertical ?? block.vertical,
      ascii: own.ascii ?? character.ascii ?? block.ascii,
      other: own.other ?? character.other ?? block.other,
    };
  }
}

/**
 * The level a style gives by itself: its `w:outlineLvl` (0-based, 9 is body text), else its built-in
 * name (`heading N`, which Word stores in English whatever the language, or `Title`).
 */
function headingOfStyle({ name = '', outline }: Style): number | undefined {
  if (outline !== undefined) return headingOf(outline);
  const named = /^heading ([1-9])$/i.exec(name);
  return named ? Number(named[1]) : /^title$/i.test(name) ? 1 : undefined;
}

/** The heading level (1 is the top) of a `w:outlineLvl`, or undefined for body text. */
export const headingOf = (outline: number): number | undefined => (outline < 9 ? outline + 1 : undefined);