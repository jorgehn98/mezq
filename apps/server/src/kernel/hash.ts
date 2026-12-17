import { createHash } from 'node:crypto';

/** The JSON values Mezq hashes: RFC 8785 data without fractional numbers. */
export type CanonicalJson = null | boolean | number | string | CanonicalJson[] | { [key: string]: CanonicalJson };

/**
 * The RFC 8785 (JCS) serialization of `value`, restricted to strings, safe integers, booleans,
 * null, arrays and plain objects. Anything else throws instead of being coerced or dropped:
 * fractions, NaN, infinities, integers beyond 2^53 - 1 (they would already have lost precision),
 * lone surrogates (RFC 8785 §3.2.2.2), `undefined`, holes, dates, class instances, bigints.
 * Errors name the path, never the value, which can be customer content.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, '$');
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of `text`. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function serialize(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) throw new TypeError(`canonicalJson: ${path} is not a safe integer`);
      // ECMAScript's Number::toString, which RFC 8785 adopts; it writes -0 as 0.
      return String(value);
    case 'string':
      return quote(value, path);
    case 'object': {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let i = 0; i < value.length; i++) {
          if (!(i in value)) throw new TypeError(`canonicalJson: ${path}[${i}] is a hole`);
          items.push(serialize(value[i], `${path}[${i}]`));
        }
        return `[${items.join(',')}]`;
      }
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new TypeError(`canonicalJson: ${path} is not a plain object`);
      const record = value as Record<string, unknown>;
      // The default sort compares UTF-16 code units, the order RFC 8785 §3.2.3 requires.
      const members = Object.keys(record)
        .sort()
        .map((key) => `${quote(key, path)}:${serialize(record[key], `${path}.${key}`)}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: ${path} has unsupported type ${typeof value}`);
  }
}

function quote(text: string, path: string): string {
  if (!text.isWellFormed()) throw new TypeError(`canonicalJson: ${path} holds a lone surrogate`);
  // JSON.stringify escapes strings exactly as RFC 8785 §3.2.2.2 prescribes (it follows ECMA-262).
  return JSON.stringify(text);
}
