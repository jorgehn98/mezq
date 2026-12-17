import pg from 'pg';
import { TENANT_PREDICATE } from '../tenant.ts';
import { startClamd } from './clamd.ts';
import { urls } from './db.ts';

// `probe` is a minimal tenant table with the standard policy. It exists only while the database
// tests run, so it never enters the migrations or the generated types.
const PROBE = `
  drop schema if exists probe cascade;
  create schema probe;
  revoke all on schema probe from public;
  grant usage on schema probe to mezq_app;
  create table probe.items (
    id uuid primary key default gen_random_uuid(),
    organization_id uuid not null,
    label text not null
  );
  alter table probe.items enable row level security;
  create policy items_tenant on probe.items to mezq_app
    using (${TENANT_PREDICATE})
    with check (${TENANT_PREDICATE});
  grant select, insert, update, delete on probe.items to mezq_app;
`;

async function run(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const [stopClamd] = await Promise.all([startClamd(), run(PROBE)]);
  return async () => {
    stopClamd();
    await run('drop schema if exists probe cascade');
  };
}
