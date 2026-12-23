import type { TrueTypeFont } from './truetype.ts';
import { num } from './writer.ts';

// The symbols IBM Plex has no glyph for and a QA text needs (EXP-D2): the sign of an exponent (10⁻⁶),
// check boxes, ℃, double arrows, bullets, circled numbers and the relations of a formula, which is
// what reading a document gives (KNW-D2). Each is drawn from straight and round shapes, or composed
// from the face's own glyphs, with the stroke of the face, so it sits with the text around it. They
// make a Type 3 font of their own beside each face (writer.ts): one code and one character each in
// its ToUnicode, so copied text gives the character back. Shapes are only ever filled: a glyph of a
// Type 3 font takes the text's fill colour, and never its stroke's.

/** A symbol: its advance and its filled shapes, in thousandths of the text's size, y up from the baseline. */
export type SymbolGlyph = { advance: number; content: string };

type Point = readonly [number, number];
/** One contour as path operators, still to be filled. */
type Path = string;

const at = ([x, y]: Point) => `${num(x)} ${num(y)}`;
const polygon = (points: readonly Point[]): Path => points.map((p, i) => `${at(p)} ${i === 0 ? 'm' : 'l'}`).join(' ') + ' h';
const fill = (...paths: Path[]) => `${paths.join(' ')} f`;
/** Contours filled by the even-odd rule: one inside another is a hole. */
const hollow = (...paths: Path[]) => `${paths.join(' ')} f*`;

const box = (x0: number, y0: number, x1: number, y1: number): Path => polygon([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
/** A circle as four cubic arcs. */
function circle(x: number, y: number, r: number): Path {
  const k = 0.5523 * r;
  return [
    `${at([x + r, y])} m`,
    `${at([x + r, y + k])} ${at([x + k, y + r])} ${at([x, y + r])} c`,
    `${at([x - k, y + r])} ${at([x - r, y + k])} ${at([x - r, y])} c`,
    `${at([x - r, y - k])} ${at([x - k, y - r])} ${at([x, y - r])} c`,
    `${at([x + k, y - r])} ${at([x + r, y - k])} ${at([x + r, y])} c h`,
  ].join(' ');
}
/** Straight strokes through the points, each with square ends, so they meet at the corners. */
function lines(w: number, ...points: Point[]): string {
  return points
    .slice(1)
    .map((b, i) => {
      const a = points[i] as Point;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const [ux, uy] = [((b[0] - a[0]) / length) * (w / 2), ((b[1] - a[1]) / length) * (w / 2)];
      return fill(polygon([[a[0] - ux - uy, a[1] - uy + ux], [a[0] - ux + uy, a[1] - uy - ux], [b[0] + ux + uy, b[1] + uy - ux], [b[0] + ux - uy, b[1] + uy + ux]]));
    })
    .join(' ');
}
/** A smooth stroke through a curve's points: one shape, offset to both sides of it. */
function curve(w: number, points: readonly Point[]): string {
  const side = (sign: number) =>
    points.map((p, i): Point => {
      const [a, b] = [points[Math.max(i - 1, 0)] as Point, points[Math.min(i + 1, points.length - 1)] as Point];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return [p[0] - (sign * (w / 2) * (b[1] - a[1])) / length, p[1] + (sign * (w / 2) * (b[0] - a[0])) / length];
    });
  return fill(polygon([...side(1), ...side(-1).reverse()]));
}
/** Points of a curve given by its parameter, from `from` to `to`. */
const sampled = (from: number, to: number, point: (t: number) => Point): Point[] => Array.from({ length: 33 }, (_, i) => point(from + ((to - from) * i) / 32));
const arc = (x: number, y: number, r: number, from: number, to: number) => sampled((from * Math.PI) / 180, (to * Math.PI) / 180, (t) => [x + r * Math.cos(t), y + r * Math.sin(t)]);

/** A glyph of the face as contours, scaled and moved; undefined when the face does not have it. */
function outline(font: TrueTypeFont, char: string, scale = 1, dx = 0, dy = 0): Path | undefined {
  const gid = font.glyphOf(char.codePointAt(0) as number);
  if (gid === 0) return undefined;
  return font
    .contours(gid)
    .map((contour) => {
      const p = contour.map(({ x, y, on }) => ({ x: x * scale + dx, y: y * scale + dy, on }));
      // A quadratic contour may leave out the points halfway between two control points.
      const middle = (a: { x: number; y: number }, b: { x: number; y: number }) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });
      const full = p.flatMap((a, i) => {
        const b = p[(i + 1) % p.length] as (typeof p)[number];
        return a.on || b.on ? [a] : [a, middle(a, b)];
      });
      const first = full.findIndex((a) => a.on);
      const points = [...full.slice(first), ...full.slice(0, first + 1)];
      let from = points[0] as (typeof p)[number];
      const ops = [`${at([from.x, from.y])} m`];
      for (let i = 1; i < points.length; i++) {
        const next = points[i] as (typeof p)[number];
        if (next.on) {
          ops.push(`${at([next.x, next.y])} l`);
          from = next;
          continue;
        }
        const end = points[++i] as (typeof p)[number];
        // The cubic with the same curve: its controls two thirds of the way to the quadratic's.
        const toward = (a: { x: number; y: number }): Point => [a.x + (2 / 3) * (next.x - a.x), a.y + (2 / 3) * (next.y - a.y)];
        ops.push(`${at(toward(from))} ${at(toward(end))} ${at([end.x, end.y])} c`);
        from = end;
      }
      return `${ops.join(' ')} h`;
    })
    .join(' ');
}

type Face = {
  font: TrueTypeFont;
  /** The stroke of its minus sign, and the height that sign is centred on. */
  t: number;
  mid: number;
  /** The glyph of the face as a symbol, or undefined. */
  own: (char: string, scale?: number, dx?: number, dy?: number) => string | undefined;
  /** Its height's middle and its foot. */
  middle: (char: string) => number;
  foot: (char: string) => number;
  advance: (char: string) => number;
};

function faceOf(font: TrueTypeFont): Face {
  const heights = (char: string) => {
    const ys = font.contours(font.glyphOf(char.codePointAt(0) as number)).flat().map((p) => p.y);
    return [Math.min(...ys), Math.max(...ys)] as const;
  };
  const [bottom, top] = heights('−');
  return {
    font,
    t: top - bottom,
    mid: (top + bottom) / 2,
    own: (char, scale, dx, dy) => {
      const path = outline(font, char, scale, dx, dy);
      return path === undefined ? undefined : fill(path);
    },
    middle: (char) => (heights(char)[0] + heights(char)[1]) / 2,
    foot: (char) => heights(char)[0],
    advance: (char) => font.advance(font.glyphOf(char.codePointAt(0) as number)),
  };
}

type Draw = (f: Face) => [advance: number, content: string | undefined];

/** The signs of an exponent or an index, at the height of the face's small figures (`like`). */
const small = (like: string): Record<'minus' | 'plus' | 'equals' | 'open' | 'close', Draw> => {
  const width = 340;
  const sign = (draw: (f: Face, y: number) => string): Draw => (f) => [width, draw(f, f.middle(like))];
  const bar = (f: Face, y: number) => fill(box(45, y - 0.4 * f.t, width - 45, y + 0.4 * f.t));
  const bracket = (char: string): Draw => (f) => [f.advance(char) * 0.6, f.own(char, 0.6, 0, f.middle(like) - 0.6 * f.middle(char))];
  return {
    minus: sign(bar),
    plus: sign((f, y) => `${bar(f, y)} ${fill(box(width / 2 - 0.4 * f.t, y - 125, width / 2 + 0.4 * f.t, y + 125))}`),
    equals: sign((f, y) => `${bar(f, y + 58)} ${bar(f, y - 58)}`),
    open: bracket('('),
    close: bracket(')'),
  };
};
const above = small('⁶');
const below = small('₂');
const raised = (char: string): Draw => (f) => [f.advance(char) * 0.62, f.own(char, 0.62, 0, f.foot('⁶'))];

/** A horizontal shape as it is, mirrored, or turned to point up or down: each point of a shape 760 wide, centred on the face's height. */
type Turn = (f: Face) => (x: number, y: number) => Point;
const right: Turn = (f) => (x, y) => [x, f.mid + y];
const left: Turn = (f) => (x, y) => [760 - x, f.mid + y];
const up: Turn = (f) => (x, y) => [310 - y, f.mid - 380 + x];
const down: Turn = (f) => (x, y) => [310 + y, f.mid + 380 - x];
const wide = (turn: Turn) => (turn === right || turn === left ? 760 : 620);
const doubleArrow = (turn: Turn): Draw => (f) => {
  const p = turn(f);
  const w = f.t * 0.95;
  return [wide(turn), [lines(w, p(430, 250), p(690, 0), p(430, -250)), lines(w, p(80, 95), p(545, 95)), lines(w, p(80, -95), p(545, -95))].join(' ')];
};
const hollowArrow = (turn: Turn): Draw => (f) => {
  const p = turn(f);
  return [wide(turn), lines(f.t * 0.8, p(80, 110), p(400, 110), p(400, 250), p(690, 0), p(400, -250), p(400, -110), p(80, -110), p(80, 110))];
};

const frame = (t: number, x0: number, y0: number, x1: number, y1: number) => hollow(box(x0, y0, x1, y1), box(x0 + t, y0 + t, x1 - t, y1 - t));
const ring = (t: number, x: number, y: number, r: number) => hollow(circle(x, y, r), circle(x, y, r - t));
const diamond = (x: number, y: number, r: number, narrow = 1): Path => polygon([[x - r * narrow, y], [x, y - r], [x + r * narrow, y], [x, y + r]]);
const checkBox = (mark: (f: Face) => string): Draw => (f) => [740, `${frame(f.t, 60, 10, 680, 630)} ${mark(f)}`];
const slash = (f: Face) => lines(f.t, [150, 0], [490, 610]);

/** A set sign: open to the right, or to the left. */
const cup = (f: Face, mirrored: boolean, dy = 0) => {
  const x = (v: number) => (mirrored ? 640 - v : v);
  const y = f.mid + dy;
  return [curve(f.t, arc(340, y, 220, 90, 270).map(([px, py]): Point => [x(px), py])), lines(f.t, [x(340), y + 220], [x(530), y + 220]), lines(f.t, [x(340), y - 220], [x(530), y - 220])].join(' ');
};
const wave = (f: Face, y: number) => curve(f.t, sampled(0, 2 * Math.PI, (t) => [70 + (460 * t) / (2 * Math.PI), y + 62 * Math.sin(t)]));
const bars = (f: Face, ...ys: number[]) => ys.map((y) => fill(box(67, y - f.t / 2, 533, y + f.t / 2))).join(' ');

/** A number in a circle, or cut out of a disc. */
const circled = (value: string, solid: boolean): Draw => (f) => {
  const scale = value.length > 1 ? 0.56 : 0.72;
  const width = [...value].reduce((n, c) => n + f.advance(c), 0) * scale;
  let x = 400 - width / 2;
  const digits = [...value].map((c) => {
    const path = outline(f.font, c, scale, x, f.mid - scale * f.middle('0')) as Path;
    x += f.advance(c) * scale;
    return path;
  });
  return [800, solid ? hollow(circle(400, f.mid, 370), ...digits) : `${ring(f.t * 0.8, 400, f.mid, 370)} ${fill(...digits)}`];
};

const DRAWN = new Map<string, Draw>([
  ['⁻', above.minus], ['⁺', above.plus], ['⁼', above.equals], ['⁽', above.open], ['⁾', above.close], ['ⁿ', raised('n')], ['ⁱ', raised('i')],
  ['₋', below.minus], ['₊', below.plus], ['₌', below.equals], ['₍', below.open], ['₎', below.close],
  ...(['C', 'F'] as const).map((unit, i): [string, Draw] => ['℃℉'[i] as string, (f) => [f.advance('°') + f.advance(unit) - 60, `${f.own('°')} ${f.own(unit, 1, f.advance('°') - 60)}`]]),

  ['☐', checkBox(() => '')],
  ['☑', checkBox((f) => lines(f.t * 1.1, [200, 320], [325, 185], [545, 485]))],
  ['☒', checkBox((f) => `${lines(f.t, [210, 160], [530, 480])} ${lines(f.t, [210, 480], [530, 160])}`)],
  ['■', () => [680, fill(box(60, 30, 620, 590))]],
  ['□', (f) => [680, frame(f.t, 60, 30, 620, 590)]],
  ['▪', (f) => [440, fill(box(70, f.mid - 150, 370, f.mid + 150))]],
  ['▫', (f) => [440, frame(f.t * 0.8, 70, f.mid - 150, 370, f.mid + 150)]],
  ['❑', (f) => [760, `${frame(f.t * 0.8, 60, 90, 620, 650)} ${fill(box(130, 10, 700, 90))} ${fill(box(620, 10, 700, 580))}`]],
  ['❒', (f) => [760, `${frame(f.t * 0.8, 60, 10, 620, 570)} ${fill(box(130, 570, 700, 650))} ${fill(box(620, 80, 700, 650))}`]],
  ['◆', (f) => [720, fill(diamond(360, f.mid, 310))]],
  ['♦', (f) => [560, fill(diamond(280, f.mid, 330, 0.7))]],
  ['❖', (f) => [760, [[380, 175], [380, -175], [205, 0], [555, 0]].map(([x, y]) => fill(diamond(x as number, f.mid + (y as number), 150))).join(' ')]],
  ['●', (f) => [600, fill(circle(300, f.mid, 235))]],
  ['○', (f) => [600, ring(f.t, 300, f.mid, 235)]],
  ['◯', (f) => [800, ring(f.t, 400, f.mid, 350)]],
  ['◦', (f) => [380, ring(f.t * 0.8, 190, f.mid, 115)]],
  ['‣', (f) => [400, fill(polygon([[70, f.mid + 160], [70, f.mid - 160], [350, f.mid]]))]],
  ['➢', (f) => [760, `${lines(f.t * 0.6, [80, f.mid + 230], [690, f.mid], [80, f.mid - 230], [240, f.mid], [80, f.mid + 230])} ${fill(polygon([[240, f.mid], [690, f.mid], [80, f.mid - 230]]))}`]],
  ['✗', (f) => [620, `${lines(f.t * 1.2, [90, 90], [540, 600])} ${lines(f.t * 1.2, [170, 660], [450, 20])}`]],
  ['✘', (f) => [660, `${lines(f.t * 2, [130, 80], [530, 610])} ${lines(f.t * 2, [130, 610], [530, 80])}`]],
  ['✔', (f) => [760, lines(f.t * 2, [130, 310], [290, 120], [630, 600])]],
  ...[...'⓪①②③④⑤⑥⑦⑧⑨⑩'].map((c, i): [string, Draw] => [c, circled(String(i), false)]),
  ...[...'⓿❶❷❸❹❺❻❼❽❾❿'].map((c, i): [string, Draw] => [c, circled(String(i), true)]),

  ['⇒', doubleArrow(right)], ['⇐', doubleArrow(left)], ['⇑', doubleArrow(up)], ['⇓', doubleArrow(down)],
  ['⇔', (f) => [880, [lines(f.t * 0.95, [570, f.mid + 250], [810, f.mid], [570, f.mid - 250]), lines(f.t * 0.95, [310, f.mid + 250], [70, f.mid], [310, f.mid - 250]), lines(f.t * 0.95, [205, f.mid + 95], [675, f.mid + 95]), lines(f.t * 0.95, [205, f.mid - 95], [675, f.mid - 95])].join(' ')]],
  ['⇨', hollowArrow(right)], ['⇦', hollowArrow(left)], ['⇧', hollowArrow(up)], ['⇩', hollowArrow(down)],
  ['↵', (f) => [700, `${lines(f.t, [590, 560], [590, 240], [120, 240])} ${lines(f.t, [270, 390], [110, 240], [270, 90])}`]],

  ['≡', (f) => [600, bars(f, f.mid + 160, f.mid, f.mid - 160)]],
  ['∼', (f) => [600, wave(f, f.mid)]],
  ['≅', (f) => [600, `${wave(f, f.mid + 175)} ${bars(f, f.mid, f.mid - 155)}`]],
  ['∝', (f) => [680, curve(f.t, sampled(0.5, 2 * Math.PI - 0.5, (t) => [340 + (285 * Math.cos(t)) / (1 + Math.sin(t) ** 2), f.mid + (430 * Math.sin(t) * Math.cos(t)) / (1 + Math.sin(t) ** 2)]))]],
  ['⩽', (f) => [f.advance('≤'), f.own('≤')]],
  ['⩾', (f) => [f.advance('≥'), f.own('≥')]],
  ['≦', (f) => [f.advance('≤'), `${f.own('≤', 1, 0, 60)} ${bars(f, f.t / 2 - 80)}`]],
  ['≧', (f) => [f.advance('≥'), `${f.own('≥', 1, 0, 60)} ${bars(f, f.t / 2 - 80)}`]],
  ['⋅', (f) => [300, fill(circle(150, f.mid, f.t * 0.85))]],
  ['∗', (f) => [500, [90, 30, 150].map((deg) => lines(f.t, ...([1, -1].map((s): Point => [250 + s * 165 * Math.cos((deg * Math.PI) / 180), f.mid + s * 165 * Math.sin((deg * Math.PI) / 180)]) as [Point, Point]))).join(' ')]],
  ['∅', (f) => [680, `${ring(f.t, 340, f.mid, 260)} ${lines(f.t, [130, f.mid - 300], [550, f.mid + 300])}`]],
  ['∈', (f) => [640, `${cup(f, false)} ${lines(f.t, [130, f.mid], [510, f.mid])}`]],
  ['∋', (f) => [640, `${cup(f, true)} ${lines(f.t, [130, f.mid], [510, f.mid])}`]],
  ['∉', (f) => [640, `${cup(f, false)} ${lines(f.t, [130, f.mid], [510, f.mid])} ${slash(f)}`]],
  ['⊂', (f) => [640, cup(f, false)]],
  ['⊃', (f) => [640, cup(f, true)]],
  ['⊄', (f) => [640, `${cup(f, false)} ${slash(f)}`]],
  ['⊆', (f) => [640, `${cup(f, false, 80)} ${lines(f.t, [130, f.mid - 290], [530, f.mid - 290])}`]],
  ['⊇', (f) => [640, `${cup(f, true, 80)} ${lines(f.t, [110, f.mid - 290], [510, f.mid - 290])}`]],
  ['∩', (f) => [640, `${curve(f.t, arc(320, 370, 215, 0, 180))} ${lines(f.t, [105, 370], [105, 35])} ${lines(f.t, [535, 370], [535, 35])}`]],
  ['∪', (f) => [640, `${curve(f.t, arc(320, 235, 215, 180, 360))} ${lines(f.t, [105, 235], [105, 570])} ${lines(f.t, [535, 235], [535, 570])}`]],
  ['∧', (f) => [640, lines(f.t, [100, 35], [320, 570], [540, 35])]],
  ['∨', (f) => [640, lines(f.t, [100, 570], [320, 35], [540, 570])]],
  ['∀', (f) => [660, `${lines(f.t, [80, 660], [330, 35], [580, 660])} ${lines(f.t, [195, 400], [465, 400])}`]],
  ['∃', (f) => [580, [lines(f.t, [470, 35], [470, 660]), ...[35, 350, 660].map((y) => lines(f.t, [120, y], [470, y]))].join(' ')]],
  ['∇', (f) => [680, lines(f.t, [100, 640], [580, 640], [340, 50], [100, 640])]],
  ['∠', (f) => [640, `${lines(f.t, [560, 35], [100, 35], [480, 580])}`]],
  ['⊥', (f) => [680, `${lines(f.t, [90, 35], [590, 35])} ${lines(f.t, [340, 35], [340, 620])}`]],
  ['⊕', (f) => [720, `${ring(f.t, 360, f.mid, 290)} ${lines(f.t, [110, f.mid], [610, f.mid])} ${lines(f.t, [360, f.mid - 250], [360, f.mid + 250])}`]],
  ['⊗', (f) => [720, `${ring(f.t, 360, f.mid, 290)} ${lines(f.t, [185, f.mid - 175], [535, f.mid + 175])} ${lines(f.t, [185, f.mid + 175], [535, f.mid - 175])}`]],
  ['∴', (f) => [640, [[320, 230], [130, -160], [510, -160]].map(([x, y]) => fill(circle(x as number, f.mid + (y as number), f.t * 0.85))).join(' ')]],
  ['‾', (f) => [500, fill(box(0, 780 - f.t, 500, 780))]],
  ['‴', (f) => [f.advance('′') * 2.4, [0, 0.7, 1.4].map((n) => f.own('′', 1, n * f.advance('′'))).join(' ')]],
  // Letters used as symbols: the same letter of the face, when it has Greek.
  ...([['ϑ', 'θ'], ['ϕ', 'φ'], ['ϒ', 'Υ'], ['ϖ', 'π']] as const).map(([c, letter]): [string, Draw] => [c, (f) => [f.advance(letter), f.own(letter)]]),
  // Angle brackets: as symbol fonts give them, and as NFC writes those.
  ...[...'\u2329\u3008\u27E8'].map((c): [string, Draw] => [c, (f) => [380, lines(f.t, [300, 740], [110, f.mid], [300, 2 * f.mid - 740])]]),
  ...[...'\u232A\u3009\u27E9'].map((c): [string, Draw] => [c, (f) => [380, lines(f.t, [80, 740], [270, f.mid], [80, 2 * f.mid - 740])]]),
]);

/** The characters drawn here when a face has no glyph for them. */
export const SYMBOLS: readonly string[] = [...DRAWN.keys()];

/** The symbols one face lacks and a document uses, drawn as they are asked for: the codes, from 1, of its Type 3 font. */
export class SymbolUse {
  /** The resource name the pages use (`F1s`). */
  readonly resource: string;
  readonly #font: TrueTypeFont;
  #face: Face | undefined;
  readonly #glyphs = new Map<string, SymbolGlyph | undefined>();
  readonly #codes = new Map<string, number>();

  constructor(font: TrueTypeFont, resource: string) {
    this.#font = font;
    this.resource = resource;
  }

  /** The symbol, drawn in this face; undefined when Mezq does not draw it, or not from this face. */
  glyph(char: string): SymbolGlyph | undefined {
    if (!DRAWN.has(char)) return undefined;
    if (!this.#glyphs.has(char)) {
      this.#face ??= faceOf(this.#font);
      const [advance, content] = (DRAWN.get(char) as Draw)(this.#face);
      this.#glyphs.set(char, content === undefined ? undefined : { advance: Math.round(advance), content });
    }
    return this.#glyphs.get(char);
  }

  /** The code of a symbol being shown: registered in the order they come. */
  code(char: string): number {
    const code = this.#codes.get(char) ?? this.#codes.size + 1;
    this.#codes.set(char, code);
    return code;
  }

  /** Every symbol shown, by its code. At most as many as DRAWN: a byte holds any. */
  shown(): { code: number; text: string; glyph: SymbolGlyph }[] {
    return [...this.#codes].map(([text, code]) => ({ code, text, glyph: this.glyph(text) as SymbolGlyph }));
  }
}
