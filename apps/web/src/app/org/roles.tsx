import { ROLES, type Role } from '@mezq/contracts/orgs';
import { useId } from 'react';
import { Badge } from '~/components/ui/badge';
import { useMessages } from '~/i18n';

/** The roles of a membership or invitation as chips, in the order the forms list them (ROLES). */
export function RoleBadges({ roles }: { roles: readonly Role[] }) {
  const m = useMessages().app.roles;
  return (
    <span className="flex flex-wrap gap-1.5">
      {ROLES.filter((role) => roles.includes(role)).map((role) => (
        <Badge key={role} variant="outline">
          {m[role]}
        </Badge>
      ))}
    </span>
  );
}

/** Checkboxes for a set of roles; the contract's roleSet decides which sets are valid. */
export function RoleChoice({ value, onChange, error }: { value: Role[]; onChange: (roles: Role[]) => void; error?: string }) {
  const m = useMessages().app;
  const id = useId();
  return (
    <fieldset aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`} className="grid gap-2">
      <legend className="mb-1.5 text-sm font-medium">{m.invitations.roles}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {ROLES.map((role, i) => (
          <label key={role} className="flex min-h-6 items-center gap-2 text-sm">
            <input
              type="checkbox"
              // The first box carries the group's error, so a failed submit can focus it.
              aria-invalid={error && i === 0 ? true : undefined}
              className="size-4 accent-primary"
              checked={value.includes(role)}
              onChange={(e) => onChange(e.target.checked ? [...value, role] : value.filter((r) => r !== role))}
            />
            {m.roles[role]}
          </label>
        ))}
      </div>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        {m.rolesHint}
      </p>
      {error && (
        <p id={`${id}-error`} className="text-xs text-danger">
          {error}
        </p>
      )}
    </fieldset>
  );
}
