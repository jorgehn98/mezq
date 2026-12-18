import { useId } from 'react';
import { FormMessage } from '~/components/field';
import { useMessages } from '~/i18n';

/**
 * Inside a command's dialog: the command would discard the editor's unsaved changes, and the user
 * confirms it with a box they tick. Unticked, the dialog says so on the box and keeps it focusable.
 */
export function DiscardConfirm({ text, value, onChange }: { text: string; value: { checked: boolean; invalid: boolean }; onChange: (value: { checked: boolean; invalid: boolean }) => void }) {
  const t = useMessages().app.cases.actions;
  const id = useId();
  return (
    <div className="grid gap-2">
      <FormMessage tone="info">{text}</FormMessage>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={value.checked}
          aria-invalid={value.invalid ? true : undefined}
          aria-describedby={value.invalid ? `${id}-error` : undefined}
          onChange={(e) => onChange({ checked: e.target.checked, invalid: false })}
        />
        {t.discardLabel}
      </label>
      {value.invalid && (
        <p id={`${id}-error`} className="text-xs text-danger">
          {t.discardRequired}
        </p>
      )}
    </div>
  );
}
