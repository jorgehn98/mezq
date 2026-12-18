import type { Locale } from '@mezq/contracts';
import { useLocale, useMessages, type Messages } from '~/i18n';
import { formatDay } from '../../format.ts';
import { atRow, getAt, groupRows, optionLabel, pathLabel, SECTIONS, specOf, type FieldSpec } from './fields.ts';

type CaseMessages = Messages['app']['cases'];

/**
 * A value of the content as QA reads it: an option's label, a day in the interface language, the
 * text as written; a list one line per row. Blank is «—».
 */
export function formatField(t: CaseMessages, locale: Locale, path: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return t.empty;
  if (Array.isArray(value)) {
    if (value.length === 0) return t.empty;
    return value
      .map((row, i) => {
        const parts = Object.entries(row as Record<string, unknown>)
          .filter(([, v]) => v !== null && v !== '')
          .map(([key, v]) => `${pathLabel(t, `${path}[${i}].${key}`).split(' · ').pop()}: ${formatField(t, locale, `${path}[${i}].${key}`, v)}`);
        return `${pathLabel(t, `${path}[${i}]`)}${parts.length ? ` — ${parts.join('; ')}` : ''}`;
      })
      .join('\n');
  }
  if (typeof value !== 'string') return t.empty;
  const kind = specOf(path)?.kind;
  if (kind?.type === 'enum') return optionLabel(t, kind.set, value);
  if (kind?.type === 'date') return formatDay(locale, value);
  return value;
}

function Rows({ fields, content, at }: { fields: FieldSpec[]; content: unknown; at: (path: string) => string }) {
  const t = useMessages().app.cases;
  const locale = useLocale();
  // A field left blank is left out: the read-only view shows what the revision says.
  const shown = fields.map((f) => ({ f, text: formatField(t, locale, at(f.path), getAt(content, at(f.path))) })).filter(({ text }) => text !== t.empty);
  if (shown.length === 0) return null;
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
      {shown.map(({ f, text }) => (
        <div key={f.path} className={f.wide ? 'grid gap-0.5 sm:col-span-2' : 'grid gap-0.5'}>
          <dt className="text-xs text-muted-foreground">{(t.fields as Record<string, string>)[f.path]}</dt>
          <dd className="break-words whitespace-pre-wrap">{text}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Whether any field of a section holds something: a section with nothing says so in one line. */
function sectionHasData(t: CaseMessages, locale: Locale, content: unknown, rows: (typeof SECTIONS)[number]['rows']): boolean {
  return rows.some((row) => ('list' in row ? ((getAt(content, row.list) ?? []) as unknown[]).length > 0 : formatField(t, locale, row.path, getAt(content, row.path)) !== t.empty));
}

/** A revision's content read-only, section by section, without blank fields: for whoever reads without editing (CAS-D8). */
export function ReadView({ content }: { content: unknown }) {
  const t = useMessages().app.cases;
  const locale = useLocale();
  return (
    <>
      {SECTIONS.map((section) => (
        <section key={section.id} aria-labelledby={`section-${section.id}`} className="grid gap-4 rounded-lg border bg-card p-5">
          <h2 id={`section-${section.id}`} className="text-base font-semibold">
            {t.sections[section.id]}
          </h2>
          {!sectionHasData(t, locale, content, section.rows) ? (
            <p className="text-sm text-muted-foreground">{t.emptySection}</p>
          ) : (
            groupRows(section.rows).map((group, g) => {
              if (!('list' in group)) return <Rows key={g} fields={group.fields} content={content} at={(p) => p} />;
              const items = (getAt(content, group.list) ?? []) as unknown[];
              if (items.length === 0) return null;
              return (
                <div key={group.list} className="grid gap-2">
                  <h3 className="text-sm font-medium">{t.fields[group.list]}</h3>
                  <ol className="grid gap-3">
                    {items.map((_, i) => (
                      <li key={i} className="grid gap-2 border-l-2 pl-3">
                        <span className="text-xs font-medium">{pathLabel(t, `${group.list}[${i}]`)}</span>
                        <Rows fields={group.fields} content={content} at={(p) => atRow(p, i)} />
                      </li>
                    ))}
                  </ol>
                </div>
              );
            })
          )}
        </section>
      ))}
    </>
  );
}
