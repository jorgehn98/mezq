import type { CaseState } from '@mezq/contracts/cases';
import { Badge } from '~/components/ui/badge';
import { useMessages } from '~/i18n';

const VARIANT: Record<CaseState, 'neutral' | 'info' | 'success' | 'outline'> = {
  draft: 'neutral',
  ready_for_evaluation: 'info',
  evaluated: 'info',
  in_approval: 'info',
  review_approved: 'success',
  withdrawn: 'outline',
};

/** A case's state as a chip, with its label (DESIGN.md §9); «En evaluación» beside it while E4 evaluates. */
export function CaseStateBadge({ state, evaluating = false }: { state: CaseState; evaluating?: boolean }) {
  const t = useMessages().app.cases;
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      <Badge variant={VARIANT[state]}>{t.states[state]}</Badge>
      {evaluating && <Badge variant="info">{t.evaluating}</Badge>}
    </span>
  );
}