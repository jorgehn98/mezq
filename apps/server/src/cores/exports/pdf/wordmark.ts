import type { Rgb } from './layout.ts';
import { num } from './writer.ts';

// The `mezq` wordmark (DESIGN.md §2) as vector paths in DeviceRGB: `m`, `e` and `q` in ink and
// the `z` in brass. The path data, fills and offsets are those of
// apps/web/public/brand/mezq-wordmark-dark.svg, copied (the image does not carry the web's public
// files); pdf.test.ts checks they still are. The SVG draws in font units, y up from the baseline,
// inside a box of 2630 × 732 whose top is 532 above the baseline. Only M, L, Q and Z occur.

export const WORDMARK_BOX = { width: 2630, height: 732, ascent: 532 };

export const WORDMARK_PATHS: { fill: string; dx: number; d: string }[] = [
  { fill: '#14201e', dx: 0, d: 'M78 0L78 520L187 520L187 434L192 434Q200 454 211.5 472Q223 490 239.5 503.5Q256 517 278.5 524.5Q301 532 331 532Q384 532 425 506Q466 480 485 426L488 426Q502 470 542 501Q582 532 645 532Q723 532 766 479.5Q809 427 809 330L809 0L700 0L700 317Q700 377 677 407.5Q654 438 604 438Q583 438 564 432.5Q545 427 530.5 416Q516 405 507 388Q498 371 498 349L498 0L389 0L389 317Q389 438 294 438Q274 438 254.5 432.5Q235 427 220 416Q205 405 196 388Q187 371 187 349L187 0Z' },
  { fill: '#14201e', dx: 882, d: 'M282 -12Q226 -12 182 7Q138 26 107 61.5Q76 97 59.5 147.5Q43 198 43 260Q43 322 59.5 372.5Q76 423 107 458.5Q138 494 182 513Q226 532 282 532Q339 532 382.5 512Q426 492 455 456.5Q484 421 498.5 374Q513 327 513 273L513 232L156 232L156 215Q156 155 191.5 116.5Q227 78 293 78Q341 78 374 99Q407 120 430 156L494 93Q465 45 410 16.5Q355 -12 282 -12ZM282 447Q254 447 230.5 437Q207 427 190.5 409Q174 391 165 366Q156 341 156 311L156 304L398 304L398 314Q398 374 367 410.5Q336 447 282 447Z' },
  { fill: '#b4864b', dx: 1438, d: 'M77 0L77 96L391 428L88 428L88 516L513 516L513 420L199 88L523 88L523 0Z' },
  { fill: '#14201e', dx: 2038, d: 'M405 86L400 86Q383 40 344.5 14Q306 -12 254 -12Q155 -12 101 59.5Q47 131 47 260Q47 389 101 460.5Q155 532 254 532Q306 532 344.5 506.5Q383 481 400 434L405 434L405 520L514 520L514 -200L405 -200ZM287 82Q337 82 371 106.5Q405 131 405 171L405 349Q405 389 371 413.5Q337 438 287 438Q230 438 196 401.5Q162 365 162 305L162 215Q162 155 196 118.5Q230 82 287 82Z' },
];

const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as unknown as Rgb;

/** The wordmark in the SVG's own units, y up from the baseline: the content of its Form XObject. */
function wordmarkContent(): string {
  const ops: string[] = [];
  for (const { fill, dx, d } of WORDMARK_PATHS) {
    const [r, g, b] = rgb(fill);
    const path: string[] = [`${num(r)} ${num(g)} ${num(b)} rg`];
    const tokens = d.match(/[MLQZ]|-?\d+(?:\.\d+)?/g) ?? [];
    let current: readonly [number, number] = [0, 0];
    for (let i = 0; i < tokens.length; ) {
      const command = tokens[i++];
      const next = () => [Number(tokens[i++]) + dx, Number(tokens[i++])] as const;
      if (command === 'M' || command === 'L') {
        current = next();
        path.push(`${num(current[0])} ${num(current[1])} ${command === 'M' ? 'm' : 'l'}`);
      } else if (command === 'Q') {
        // A quadratic segment as the cubic with the same curve: controls two thirds of the way to its control point.
        const [control, end] = [next(), next()];
        const c1 = [current[0] + (2 / 3) * (control[0] - current[0]), current[1] + (2 / 3) * (control[1] - current[1])] as const;
        const c2 = [end[0] + (2 / 3) * (control[0] - end[0]), end[1] + (2 / 3) * (control[1] - end[1])] as const;
        path.push(`${num(c1[0])} ${num(c1[1])} ${num(c2[0])} ${num(c2[1])} ${num(end[0])} ${num(end[1])} c`);
        current = end;
      } else if (command === 'Z') {
        path.push('h');
      } else {
        throw new Error(`wordmark: unexpected path command ${command}`);
      }
    }
    path.push('f');
    ops.push(path.join(' '));
  }
  return ops.join('\n');
}

/** The wordmark as a Form XObject: drawn once in the file, shown on every page by name. */
export const WORDMARK_FORM = {
  name: 'Wm',
  bbox: [0, WORDMARK_BOX.ascent - WORDMARK_BOX.height, WORDMARK_BOX.width, WORDMARK_BOX.ascent] as const,
  content: wordmarkContent(),
};

/** PDF operators showing the wordmark `height` points tall with the top of its box at (`x`, `top`), on a page `pageHeight` tall. */
export function placeWordmark(x: number, top: number, height: number, pageHeight: number): string {
  const scale = height / WORDMARK_BOX.height;
  return `${num(scale, 6)} 0 0 ${num(scale, 6)} ${num(x)} ${num(pageHeight - top - WORDMARK_BOX.ascent * scale)} cm /${WORDMARK_FORM.name} Do`;
}
