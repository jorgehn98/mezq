import { LOCALES } from '@mezq/contracts';
import {
  ANSWERS,
  BATCH_STATUSES,
  CAPA_ACTION_STATUSES,
  CAPA_ACTION_TYPES,
  caseContentV1,
  CLASSIFICATIONS,
  DETECTION_METHODS,
  IMPACT_AREAS,
  INVESTIGATION_METHODS,
  ROOT_CAUSE_CATEGORIES,
  type CaseContentV1,
  type CaseDocumentLink,
} from '@mezq/contracts/cases';
import type { Messages } from '~/i18n';

/*
 * The editor's map of a case's content (CAS-D2): every field once, by its path, with how it is
 * edited. The editor and the read-only view are drawn from it, and the same paths name what the
 * readiness rules point at and what each revision changed (`capa.actions[1].dueOn`).
 */

type CaseMessages = Messages['app']['cases'];
export type OptionSet = keyof CaseMessages['options'];
export type FieldKind = { type: 'line' | 'paragraph' | 'date' } | { type: 'enum'; options: readonly string[]; set: OptionSet; required?: true };
/** A field by its path; inside a list, relative to the list's item (`capa.actions[].dueOn`). */
export type FieldSpec = { path: string; kind: FieldKind; wide?: true };
export type ListPath = 'event.immediateActions' | 'product.batches' | 'capa.actions';
export type ListSpec = { list: ListPath; fields: FieldSpec[] };
export type SectionId = Exclude<keyof CaseMessages['sections'], 'documents'>;

const line = { type: 'line' } as const;
const paragraph = { type: 'paragraph' } as const;
const date = { type: 'date' } as const;
const choice = (options: readonly string[], set: OptionSet) => ({ type: 'enum', options, set }) as const;
const text = (path: string): FieldSpec => ({ path, kind: paragraph, wide: true });

export const SECTIONS: { id: SectionId; rows: (FieldSpec | ListSpec)[] }[] = [
  {
    id: 'header',
    rows: [
      { path: 'header.title', kind: line, wide: true },
      { path: 'header.externalReference', kind: line },
      { path: 'header.language', kind: { type: 'enum', options: LOCALES, set: 'languages', required: true } },
    ],
  },
  {
    id: 'event',
    rows: [
      { path: 'event.occurredOn', kind: date },
      { path: 'event.detectedOn', kind: date },
      { path: 'event.recordedOn', kind: date },
      { path: 'event.detectionMethod', kind: choice(DETECTION_METHODS, 'detectionMethods') },
      { path: 'event.areaOrProcess', kind: line, wide: true },
      text('event.description'),
      { list: 'event.immediateActions', fields: [text('event.immediateActions[].description'), { path: 'event.immediateActions[].takenOn', kind: date }] },
      text('event.immediateActionsNotApplicable'),
    ],
  },
  {
    id: 'product',
    rows: [
      { path: 'product.nameOrCode', kind: line },
      { path: 'product.affected', kind: choice(ANSWERS, 'answers') },
      { list: 'product.batches', fields: [{ path: 'product.batches[].lot', kind: line }, { path: 'product.batches[].status', kind: choice(BATCH_STATUSES, 'batchStatuses') }] },
      text('product.marketActionAssessment'),
    ],
  },
  {
    id: 'classification',
    rows: [{ path: 'classification.proposed', kind: choice(CLASSIFICATIONS, 'classifications') }, text('classification.justification')],
  },
  {
    id: 'impact',
    // Each area's answer and its notes side by side.
    rows: IMPACT_AREAS.flatMap((area): FieldSpec[] => [{ path: `impact.${area}.answer`, kind: choice(ANSWERS, 'answers') }, { path: `impact.${area}.notes`, kind: paragraph }]),
  },
  {
    id: 'investigation',
    rows: [
      { path: 'investigation.method', kind: choice(INVESTIGATION_METHODS, 'investigationMethods') },
      { path: 'investigation.rootCauseCategory', kind: choice(ROOT_CAUSE_CATEGORIES, 'rootCauseCategories') },
      text('investigation.rootCauseStatement'),
      text('investigation.systemicCausesExcluded'),
      { path: 'investigation.closedOn', kind: date },
    ],
  },
  {
    id: 'capa',
    rows: [
      {
        list: 'capa.actions',
        fields: [
          { path: 'capa.actions[].type', kind: choice(CAPA_ACTION_TYPES, 'capaActionTypes') },
          { path: 'capa.actions[].status', kind: choice(CAPA_ACTION_STATUSES, 'capaActionStatuses') },
          text('capa.actions[].description'),
          { path: 'capa.actions[].ownerFunction', kind: line },
          { path: 'capa.actions[].dueOn', kind: date },
          { path: 'capa.actions[].completedOn', kind: date },
        ],
      },
      text('capa.effectiveness.criterion'),
      text('capa.effectiveness.method'),
      { path: 'capa.effectiveness.plannedOn', kind: date },
      text('capa.effectiveness.notNeededJustification'),
      text('capa.notApplicable'),
    ],
  },
];

/** A section's rows in order, consecutive fields together: a grid of fields, then a list, then fields again. */
export function groupRows(rows: readonly (FieldSpec | ListSpec)[]): ({ fields: FieldSpec[] } | ListSpec)[] {
  const groups: ({ fields: FieldSpec[] } | ListSpec)[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if ('list' in row) groups.push(row);
    else if (last && 'fields' in last && !('list' in last)) last.fields.push(row);
    else groups.push({ fields: [row] });
  }
  return groups;
}

/** A new row of each list: every field blank, the CAPA action's status too (the user must choose it, CAS-D6). */
export const BLANK_ROWS: Record<ListPath, Record<string, null>> = {
  'event.immediateActions': { description: null, takenOn: null },
  'product.batches': { lot: null, status: null },
  'capa.actions': { type: null, description: null, ownerFunction: null, dueOn: null, status: null, completedOn: null },
};

export type Segment = string | number;

/** `capa.actions[1].dueOn` as its segments: `['capa', 'actions', 1, 'dueOn']`. */
export const segments = (path: string): Segment[] => path.split(/\.|\[(\d+)\]/).filter((s) => s !== undefined && s !== '').map((s) => (/^\d+$/.test(s) ? Number(s) : s));

/** Segments back to a path, indices in brackets: the grammar of the rules' targets. */
export const pathOf = (segs: readonly PropertyKey[]): string =>
  segs.reduce<string>((path, s) => (typeof s === 'number' ? `${path}[${s}]` : path ? `${path}.${String(s)}` : String(s)), '');

/** A path with its indices taken out (`capa.actions[].dueOn`): the key of its label. */
export const templateOf = (path: string) => path.replace(/\[\d+\]/g, '[]');

/** A field inside a list's item, at row `index`: `capa.actions[].dueOn`, 1 → `capa.actions[1].dueOn`. */
export const atRow = (path: string, index: number) => path.replace('[]', `[${index}]`);

export function getAt(value: unknown, path: string): unknown {
  let current = value;
  for (const s of segments(path)) current = current === null || current === undefined ? undefined : (current as Record<Segment, unknown>)[s];
  return current;
}

/** A copy of `value` with `path` set: only the objects and lists along the path are copied. */
export function setAt<T>(value: T, path: string, next: unknown): T {
  const go = (current: unknown, [head, ...rest]: Segment[]): unknown => {
    if (head === undefined) return next;
    if (Array.isArray(current) || typeof head === 'number') {
      const copy: unknown[] = Array.isArray(current) ? [...(current as unknown[])] : [];
      copy[head as number] = go(copy[head as number], rest);
      return copy;
    }
    const copy: Record<string, unknown> = { ...(current as Record<string, unknown>) };
    copy[head] = go(copy[head], rest);
    return copy;
  };
  return go(value, segments(path)) as T;
}

/**
 * What QA reads for a path: the field's label, with the row it belongs to (`Acción CAPA 2 · Fecha
 * límite`). A path the catalog does not know reads as itself.
 */
export function pathLabel(t: CaseMessages, path: string): string {
  const fields = t.fields as Record<string, string>;
  const row = /^(event\.immediateActions|product\.batches|capa\.actions)\[(\d+)\](?:\.(.+))?$/.exec(path);
  if (row) {
    const [, list, index, field] = row as unknown as [string, ListPath, string, string | undefined];
    const rowLabel = t.rows[list].replace('{n}', String(Number(index) + 1));
    return field ? `${rowLabel} · ${fields[`${list}[].${field}`] ?? field}` : rowLabel;
  }
  return fields[path] ?? path;
}

export const optionLabel = (t: CaseMessages, set: OptionSet, value: string) => (t.options[set] as Record<string, string>)[value] ?? value;

/** The spec of a field by its path, inside a list too. */
export function specOf(path: string): FieldSpec | undefined {
  const template = templateOf(path);
  for (const section of SECTIONS) {
    for (const row of section.rows) {
      const found = 'list' in row ? row.fields.find((f) => f.path === template) : row.path === template ? row : undefined;
      if (found) return found;
    }
  }
  return undefined;
}

/** Sorted keys at every level: two contents compare equal whatever order their keys came in (jsonb reorders them). */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const sameLinks = (a: readonly CaseDocumentLink[], b: readonly CaseDocumentLink[]) => {
  const key = (links: readonly CaseDocumentLink[]) => canonical([...links].map((l) => ({ role: l.role, evidenceKind: l.evidenceKind, versionId: l.versionId })).sort((x, y) => (x.versionId < y.versionId ? -1 : 1)));
  return key(a) === key(b);
};

/**
 * The errors once row `index` of `list` is removed: that row's go, and those of the rows after it
 * move up one, so each error stays on the field it was about.
 */
export function withoutRow<V>(errors: ReadonlyMap<string, V>, list: ListPath, index: number): Map<string, V> {
  const row = new RegExp(`^${list.replace(/\./g, '\\.')}\\[(\\d+)\\]`);
  const next = new Map<string, V>();
  for (const [path, value] of errors) {
    const at = row.exec(path);
    if (!at) next.set(path, value);
    else if (Number(at[1]) > index) next.set(path.replace(row, `${list}[${Number(at[1]) - 1}]`), value);
    else if (Number(at[1]) < index) next.set(path, value);
  }
  return next;
}

export type DraftCheck = { ok: true; content: CaseContentV1 } | { ok: false; errors: Map<string, 'invalid' | 'statusRequired'> };

/**
 * The draft as it would be saved: parsed with the contract's schema (CAS-D2), the same the server
 * applies, plus the editor's own rule that every CAPA action has its status chosen (CAS-D6: the
 * content gives it no default). On failure, the path of each field to correct.
 */
export function checkDraft(draft: unknown): DraftCheck {
  const errors = new Map<string, 'invalid' | 'statusRequired'>();
  const parsed = caseContentV1.safeParse(draft);
  if (!parsed.success) for (const issue of parsed.error.issues) errors.set(pathOf(issue.path), 'invalid');
  const actions = (getAt(draft, 'capa.actions') ?? []) as { status?: unknown }[];
  actions.forEach((action, i) => {
    if (action.status === null || action.status === undefined || action.status === '') errors.set(`capa.actions[${i}].status`, 'statusRequired');
  });
  return parsed.success && errors.size === 0 ? { ok: true, content: parsed.data } : { ok: false, errors };
}