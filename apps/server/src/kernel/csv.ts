/**
 * One RFC 4180 field. A formula (a value starting with = + - @) is prefixed with ' so that a
 * spreadsheet reads it as text instead of running it (CSV injection), and so is one after any character
 * a spreadsheet may split on inside the value: quoting does not stop one that opens the file with
 * another separator, `;` in Spanish and most EU locales. A leading tab or carriage return is too.
 */
export function csvField(value: string | number | null): string {
  if (value === null) return '';
  const text = String(value).replace(/(^|[;,\t\r\n])(?=[\s"]*[=+\-@])|^(?=[\t\r])/g, "$1'");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** A CSV document for people: CRLF line ends, as RFC 4180 writes it, after a byte order mark, without which Excel does not read it as UTF-8. */
export function csvDocument(rows: readonly (readonly (string | number | null)[])[]): string {
  return `\uFEFF${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}
