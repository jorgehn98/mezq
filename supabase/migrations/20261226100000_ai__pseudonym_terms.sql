-- Terms an organization pseudonymizes (stage E4, T21; AI-D8 and EVL-D7): the names an evaluation
-- replaces with markers before its prompt leaves Mezq. The list is replaced whole by
-- setPseudonymTerms, audited with its count and hash only. Unique ignoring case within an
-- organization, as validatePseudonymTerms requires; the code validates the rest (length in code
-- points, no control characters, nothing like a marker).
create table ai.pseudonym_terms (
  organization_id uuid not null,
  term text not null check (char_length(term) between 3 and 200),
  created_by uuid not null,
  created_at timestamptz(3) not null default now(),
  primary key (organization_id, term)
);
create unique index pseudonym_terms_folded_idx on ai.pseudonym_terms (organization_id, lower(term));

-- Only the organization in scope, as every organization row of ai (AI-D6); there is no platform list.
alter table ai.pseudonym_terms enable row level security;
create policy pseudonym_terms_tenant on ai.pseudonym_terms to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- A change removes and adds terms; a term is never updated.
grant select, insert, delete on ai.pseudonym_terms to mezq_app;
