import { Badge } from '~/components/ui/badge';
import type { Messages } from '~/i18n';

// Synthetic sample: identifiers and citations are the same in every language. The rule's finding is
// one QA can really be given (minor_with_impact, which does not block a submission), in the rule's
// own words (catalog.test.ts): it names a field, in each language, and no document.
const FINDINGS = [
  { variant: 'warning', origin: 'assisted', source: 'INV-0142 §4.2' },
  { variant: 'danger', origin: 'rule', source: undefined },
  { variant: 'info', origin: 'assisted', source: 'CAPA-0311 §3' },
] as const;

/** A static, illustrative review: how a record, its findings and the pending human decision read. */
export function ReviewSample({ m }: { m: Messages['site']['sample'] }) {
  return (
    <figure aria-labelledby="sample-caption" className="w-full">
      <div className="overflow-hidden rounded-lg border bg-card text-card-foreground shadow-overlay">
        <div className="flex items-start justify-between gap-4 border-b px-5 py-4">
          <div className="min-w-0">
            <p className="font-mono text-xs text-muted-foreground">
              DEV-2026-0142 <span aria-hidden>·</span> {m.kind}
            </p>
            <p className="mt-1 text-base font-medium text-balance">{m.title}</p>
          </div>
          <Badge variant="info">{m.status}</Badge>
        </div>

        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b bg-muted/60 px-5 py-2.5 text-xs">
          <span className="text-muted-foreground">{m.related}</span>
          <span className="font-mono">INV-0142</span>
          <span className="font-mono">CAPA-0311</span>
        </div>

        <div className="flex items-baseline justify-between px-5 pt-4 pb-1">
          <p className="text-sm font-semibold">{m.findingsHeading}</p>
          <p className="font-mono text-xs text-muted-foreground">{m.findingsCount}</p>
        </div>
        <ol className="divide-y">
          {FINDINGS.map((f, i) => {
            const text = m.findings[i];
            if (!text) return null;
            return (
              <li key={text.type} className="grid gap-2 px-5 py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={f.variant}>{text.type}</Badge>
                  <span className="font-mono text-xs text-muted-foreground">
                    {f.origin === 'rule' ? m.originRule : m.originAssisted}
                  </span>
                </div>
                <p className="text-sm">{text.text}</p>
                <p className="font-mono text-xs text-muted-foreground">
                  {m.source}: <span className="text-foreground">{f.source ?? ('source' in text ? text.source : '')}</span>
                </p>
              </li>
            );
          })}
        </ol>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t bg-muted/60 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="text-sm font-medium">{m.decisionLabel}</span>
            <Badge variant="neutral">{m.decisionStatus}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{m.decisionNote}</p>
        </div>
      </div>
      <figcaption id="sample-caption" className="mt-3 text-xs text-muted-foreground">
        <span className="sr-only">{m.label}. </span>
        {m.caption}
      </figcaption>
    </figure>
  );
}
