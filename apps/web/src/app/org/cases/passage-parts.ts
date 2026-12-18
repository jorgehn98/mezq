import type { QuoteMatch } from '@mezq/contracts/evaluations';

/**
 * A passage split around its verified quote (EVL-D5): `match` holds offsets in the content as stored
 * (UTF-16 units, end excluded), so the slice is taken as is. Without a match, or with offsets that do
 * not fit the content, the passage is shown whole, without a highlight.
 */
export function passageParts(content: string, match: QuoteMatch | null): { before: string; quote: string; after: string } | undefined {
  if (!match || match.start < 0 || match.end <= match.start || match.end > content.length) return undefined;
  return { before: content.slice(0, match.start), quote: content.slice(match.start, match.end), after: content.slice(match.end) };
}
