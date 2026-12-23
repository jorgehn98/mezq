import { reasonText } from '@mezq/contracts/auth';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Field, focusFirstInvalid, FormMessage } from '~/components/field';
import { Form } from '~/components/form';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { useMessages } from '~/i18n';
import { errorText } from './errors.ts';
import { oddCharacters } from './forms.ts';

export interface Command {
  title: string;
  text: string;
  submit: string;
  destructive?: boolean;
  /** Audited commands ask for a reason (Annex 11); it goes to the audit trail. */
  reason: boolean;
  /** Extra controls above the reason; `valid` false keeps the dialog open. */
  extra?: ReactNode;
  valid?: () => boolean;
  run: (reason: string) => Promise<unknown>;
  onDone: (result: unknown) => void;
  /** A command's own words for a refusal; undefined leaves it to the API's code (errorText). */
  errorText?: (error: unknown) => string | undefined;
}

/** Confirms one command, with its reason when audited, and shows the API's refusal in place. */
export function CommandDialog({ command, onClose }: { command: Command | undefined; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog busy={busy} open={command !== undefined} onOpenChange={(open) => !open && onClose()}>
      {/* The popup unmounts when closed, so each command starts with an empty form. */}
      <DialogContent>{command && <CommandForm command={command} onClose={onClose} onBusy={setBusy} />}</DialogContent>
    </Dialog>
  );
}

function CommandForm({ command, onClose, onBusy }: { command: Command; onClose: () => void; onBusy: (busy: boolean) => void }) {
  const m = useMessages();
  const [reason, setReason] = useState('');
  const [invalid, setInvalid] = useState(false);
  const run = useMutation({
    mutationFn: async (text: string) => {
      onBusy(true);
      try {
        return await command.run(text);
      } finally {
        onBusy(false);
      }
    },
    onSuccess: (result) => {
      command.onDone(result);
      onClose();
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const extraOk = command.valid?.() ?? true;
    const checked = command.reason ? reasonText.safeParse(reason) : undefined;
    setInvalid(checked?.success === false);
    if (extraOk && checked?.success !== false) run.mutate(checked?.data ?? '');
    else focusFirstInvalid(event.currentTarget);
  }

  return (
    <Form pending={run.isPending} onSubmit={submit} className="grid gap-4">
      <DialogTitle>{command.title}</DialogTitle>
      <DialogDescription>{command.text}</DialogDescription>
      {run.error && <FormMessage tone="error">{command.errorText?.(run.error) ?? errorText(m, run.error)}</FormMessage>}
      {command.extra}
      {command.reason && (
        <Field label={m.app.reason} hint={m.app.reasonHint} error={invalid ? (oddCharacters(reason) ? m.auth.fields.characters : m.auth.fields.reason) : undefined}>
          {(control) => <Input {...control} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" type="button" />}>{m.app.cancel}</DialogClose>
        <Button type="submit" variant={command.destructive ? 'destructive' : 'default'}>
          {command.submit}
        </Button>
      </DialogFooter>
    </Form>
  );
}
