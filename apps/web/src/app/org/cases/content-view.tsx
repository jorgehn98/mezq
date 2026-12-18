import type { Locale } from '@mezq/contracts';
import { fill, useLocale, useMessages, type Messages } from '~/i18n';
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

/**
 * Blank fields QA needs to see blank before approving, so they are never folded away: the
 * assessment of a market action, the «no procede» justifications and the effectiveness check.
 */
export const RELEVANT_WHEN_BLANK: readonly string[] = [
  'product.marketActionAssessment',
  'event.immediateActionsNotApplicable',
  'capa.notApplicable',
  'capa.effectiveness.criterion',
  'capa.effectiveness.method',
  'capa.effectiveness.plannedOn',
  'capa.effectiveness.notNeededJustification',
];

type Shown = { f: FieldSpec; path: string; text: string };

function Rows({ items }: { items: Shown[] }) {
  const t = useMessages().app.cases;
  if (items.length === 0) return null;
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
      {items.map(({ f, path, text }) => (
        <div key={path} className={f.wide ? 'grid gap-0.5 sm:col-span-2' : 'grid gap-0.5'}>
          <dt className="text-xs text-muted-foreground">{pathLabel(t, path).split(' · ').pop()}</dt>
          <dd className={text === t.empty ? 'text-muted-foreground' : 'break-words whitespace-pre-wrap'}>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * A revision's content read-only, section by section, for whoever reads without editing (CAS-D8).
 * What is filled in is shown; what is not is never hidden: the blanks QA must weigh stay in place
 * with «—», and the rest are folded under «N fields not filled in».
 */
export function ReadView({ content }: { content: unknown }) {
  const t = useMessages().app.cases;
  const locale = useLocale();
  const read = (f: FieldSpec, path: string): Shown => ({ f, path, text: formatField(t, locale, path, getAt(content, path)) });
  return (
    <>
      {SECTIONS.map((section) => {
        const blanks: Shown[] = [];
        const visible = (items: Shown[]) => {
          for (const item of items) if (item.text === t.empty && !RELEVANT_WHEN_BLANK.includes(item.path)) blanks.push(item);
          return items.filter((item) => item.text !== t.empty || RELEVANT_WHEN_BLANK.includes(item.path));
        };
        const groups = groupRows(section.rows).map((group, g) => {
          if (!('list' in group)) return <Rows key={g} items={visible(group.fields.map((f) => read(f, f.path)))} />;
          const rows = (getAt(content, group.list) ?? []) as unknown[];
          if (rows.length === 0) {
            blanks.push({ f: { path: group.list, kind: { type: 'line' } }, path: group.list, text: t.empty });
            return null;
          }
          return (
            <div key={group.list} className="grid gap-2">
              <h3 className="text-sm font-medium">{t.fields[group.list]}</h3>
              <ol className="grid gap-3">
                {rows.map((_, i) => (
                  <li key={i} className="grid gap-2 border-l-2 pl-3">
                    <span className="text-xs font-medium">{pathLabel(t, `${group.list}[${i}]`)}</span>
                    <Rows items={visible(group.fields.map((f) => read(f, atRow(f.path, i))))} />
                  </li>
                ))}
              </ol>
            </div>
          );
        });
        return (
          <section key={section.id} aria-labelledby={`section-${section.id}`} className="grid gap-4 rounded-lg border bg-card p-5">
            <h2 id={`section-${section.id}`} className="text-base font-semibold">
              {t.sections[section.id]}
            </h2>
            {groups}
            {blanks.length > 0 && (
              <details className="text-sm">
                <summary className="w-fit cursor-pointer rounded-sm text-link">{blanks.length === 1 ? t.emptyField : fill(t.emptyFields, { count: blanks.length })}</summary>
                <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
                  {blanks.map(({ path }) => (
                    <div key={path} className="contents">
                      <dt className="text-muted-foreground">{pathLabel(t, path)}</dt>
                      <dd className="text-muted-foreground">{t.empty}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </section>
        );
      })}
    </>
  );
}
