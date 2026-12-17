/**
 * One RFC 4180 field. A value starting with = + - @, a tab or a carriage return is prefixed with '
 * so that a spreadsheet reads it as text instead of running it as a formula (CSV injection).
 */
export function csvField(value: string | number | null): string {
  if (value === null) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** A CSV document with CRLF line ends, as RFC 4180 writes it. */
export function csvDocument(rows: readonly (readonly (string | number | null)[])[]): string {
  return `${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}