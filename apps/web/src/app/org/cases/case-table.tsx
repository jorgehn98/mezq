import type { CaseSummary } from '@mezq/contracts/cases';
import { Link } from 'react-router';
import { useLocale, useMessages } from '~/i18n';
import { formatDateTime } from '../../format.ts';
import { CaseStateBadge } from './state-badge.tsx';

/** Cases as rows: reference and title, state, who reviews and approves, last change; with `me`, the user's part in each («Mi trabajo»). */
export function CaseTable({ slug, items, me }: { slug: string; items: CaseSummary[]; me?: string }) {
  const t = useMessages().app.cases;
  const locale = useLocale();
  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full text-left text-sm">
        <thead className="border-b text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.caseTitle}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.state}</th>
            {me && <th scope="col" className="px-4 py-2.5 font-medium">{t.myRole}</th>}
            <th scope="col" className="px-4 py-2.5 font-medium">{t.reviewer}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.approver}</th>
            <th scope="col" className="px-4 py-2.5 font-medium">{t.updated}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((c) => (
            <tr key={c.id}>
              <td className="px-4 py-3">
                <span className="block font-mono text-xs text-muted-foreground">{c.reference}</span>
                <Link to={`/app/o/${slug}/cases/${c.id}`} className="font-medium break-words text-link underline-offset-4 hover:underline">
                  {c.title ?? t.untitled}
                </Link>
              </td>
              <td className="px-4 py-3">
                <CaseStateBadge state={c.state} evaluating={c.evaluationInProgress} />
              </td>
              {me && <td className="px-4 py-3 font-medium">{c.reviewer?.userId === me ? t.reviewer : c.approver?.userId === me ? t.approver : t.empty}</td>}
              <td className="px-4 py-3">{c.reviewer?.displayName ?? <span className="text-muted-foreground">{t.unassigned}</span>}</td>
              <td className="px-4 py-3">{c.approver?.displayName ?? <span className="text-muted-foreground">{t.unassigned}</span>}</td>
              <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatDateTime(locale, c.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}