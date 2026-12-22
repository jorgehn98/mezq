import pg from 'pg';
import type { TestProject } from 'vitest/node';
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

// The local ports are the same for every Supabase project: another one's stack may be answering there,
// and the tests would write to its database. Only Mezq's has the job queue of the kernel.
const OURS = `
  do $$ begin
    if to_regclass('kernel.jobs') is null then
      raise exception 'the database on the local port is not Mezq''s, or has no migrations: run pnpm db:start';
    end if;
  end $$;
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

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  await run(OURS);
  const clamd = await startClamd();
  try {
    await run(PROBE);
  } catch (error) {
    clamd.stop();
    throw error;
  }
  project.provide('clamdPort', clamd.port);
  return async () => {
    try {
      await run('drop schema if exists probe cascade');
    } finally {
      clamd.stop();
    }
  };
}
