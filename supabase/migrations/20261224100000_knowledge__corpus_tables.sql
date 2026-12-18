-- The regulatory corpus moves to tables of its own (KNW-D1, KNW-D5; decided after T13 and measured in
-- T14). Under row level security `@@`, which is not leakproof, is never an index condition while a
-- policy has to be checked first, so full text over the shared tables walked every corpus row. The
-- corpus is public text that every scope reads: its tables let mezq_app read with `using (true)`, a
-- policy with nothing to check before the query's own conditions, and then the GIN index serves `@@`
-- and the HNSW index orders vectors (EXPLAIN as mezq_app inside withTenant, knowledge.db.test.ts).
-- Only the platform's scope writes them: no organization, and no user or withPlatform's marker.
-- The organizations' tables keep only organization rows.

do $$
begin
  if exists (select from knowledge.texts where organization_id is null) then
    raise exception 'corpus rows in the organization tables: move them before this migration';
  end if;
end
$$;

drop policy texts_platform on knowledge.texts;
drop policy texts_corpus_read on knowledge.texts;
drop policy chunks_platform on knowledge.chunks;
drop policy chunks_corpus_read on knowledge.chunks;
drop policy embeddings_platform on knowledge.embeddings;
drop policy embeddings_corpus_read on knowledge.embeddings;
drop index knowledge.embeddings_corpus_hnsw_idx;
alter table knowledge.texts alter column organization_id set not null;
alter table knowledge.chunks alter column organization_id set not null;
alter table knowledge.embeddings alter column organization_id set not null;

-- The same shapes as the organization tables, without an organization.
create table knowledge.corpus_texts (
  source_kind text not null check (source_kind ~ '^[a-z][a-z_]{0,62}$'),
  source_id uuid not null,
  pipeline_version integer not null check (pipeline_version >= 1),
  format text not null check (format in ('pdf', 'docx', 'txt')),
  title text not null check (char_length(title) between 1 and 255),
  status text not null check (status in ('complete', 'with_gaps', 'requires_ocr')),
  content text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  pages jsonb check (pages is null or jsonb_typeof(pages) = 'array'),
  pages_without_text integer[] not null default '{}',
  created_at timestamptz(3) not null default now(),
  -- Set by ingest in the transaction that stores the text and its chunks: from then on neither the
  -- text nor its chunks change, and nothing is added to them (triggers below).
  sealed_at timestamptz(3),
  primary key (source_kind, source_id),
  check ((status = 'requires_ocr') = (content = ''))
);

create table knowledge.corpus_chunks (
  id uuid primary key,
  source_kind text not null,
  source_id uuid not null,
  ordinal integer not null check (ordinal >= 0),
  content text not null check (content <> ''),
  section_path text[] not null default '{}',
  char_start integer not null check (char_start >= 0),
  char_end integer not null,
  page_start integer check (page_start >= 1),
  page_end integer check (page_end >= page_start),
  page_label_start text check (char_length(page_label_start) <= 64),
  page_label_end text check (char_length(page_label_end) <= 64),
  paragraph_start integer check (paragraph_start >= 1),
  paragraph_end integer check (paragraph_end >= paragraph_start),
  tokens integer not null check (tokens >= 1),
  search tsvector generated always as (to_tsvector('spanish'::regconfig, content) || to_tsvector('english'::regconfig, content)) stored,
  unique (source_kind, source_id, ordinal),
  check (char_end > char_start),
  foreign key (source_kind, source_id) references knowledge.corpus_texts (source_kind, source_id) on delete cascade
);
create index corpus_chunks_search_idx on knowledge.corpus_chunks using gin (search);

create table knowledge.corpus_embeddings (
  chunk_id uuid not null references knowledge.corpus_chunks (id) on delete cascade,
  profile text not null check (profile ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  source_kind text not null,
  source_id uuid not null,
  embedding extensions.vector(1024) not null,
  created_at timestamptz(3) not null default now(),
  primary key (chunk_id, profile)
);
create index corpus_embeddings_source_idx on knowledge.corpus_embeddings (source_kind, source_id);
create index corpus_embeddings_hnsw_idx on knowledge.corpus_embeddings using hnsw (embedding extensions.vector_cosine_ops);

alter table knowledge.corpus_texts enable row level security;
alter table knowledge.corpus_chunks enable row level security;
alter table knowledge.corpus_embeddings enable row level security;

-- Every scope reads the corpus; only the platform's writes it. Nothing is ever removed or replaced: a
-- release freezes a version's text, so a new extraction needs a new version (CRP-D3).
create policy corpus_texts_read on knowledge.corpus_texts for select to mezq_app using (true);
create policy corpus_texts_write on knowledge.corpus_texts for insert to mezq_app
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy corpus_texts_seal on knowledge.corpus_texts for update to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy corpus_chunks_read on knowledge.corpus_chunks for select to mezq_app using (true);
create policy corpus_chunks_write on knowledge.corpus_chunks for insert to mezq_app
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy corpus_embeddings_read on knowledge.corpus_embeddings for select to mezq_app using (true);
create policy corpus_embeddings_write on knowledge.corpus_embeddings for insert to mezq_app
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));

grant select, insert on knowledge.corpus_texts to mezq_app;
grant update (sealed_at) on knowledge.corpus_texts to mezq_app;

-- The seal (KNW-D1): once a corpus text is sealed, it and its chunks are never changed or removed and
-- no chunk is added; its vectors are only ever added (a new embedding profile), never changed or
-- removed. Also binding on the tables' owner. A row of a source whose text is gone (a cascade from an
-- unsealed text) passes: only a sealed text protects its rows.
create function knowledge.keep_corpus_text_sealed() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if old.sealed_at is not null then
      raise exception 'a sealed corpus text is never removed' using errcode = 'P0001';
    end if;
    return old;
  end if;
  -- Sealing is the only change, once: every other column stays as inserted.
  if old.sealed_at is not null or new.sealed_at is null
    or (to_jsonb(new) - 'sealed_at') is distinct from (to_jsonb(old) - 'sealed_at') then
    raise exception 'a sealed corpus text never changes' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function knowledge.keep_corpus_text_sealed() from public;
create trigger corpus_texts_sealed before update or delete on knowledge.corpus_texts
  for each row execute function knowledge.keep_corpus_text_sealed();

create function knowledge.keep_corpus_rows_sealed() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  -- The row's text before (an update or delete) and after (an insert or update): neither may be sealed.
  if (tg_op <> 'INSERT' and exists (select from knowledge.corpus_texts t where t.source_kind = old.source_kind and t.source_id = old.source_id and t.sealed_at is not null))
    or (tg_op <> 'DELETE' and exists (select from knowledge.corpus_texts t where t.source_kind = new.source_kind and t.source_id = new.source_id and t.sealed_at is not null)) then
    raise exception 'the chunks and vectors of a sealed corpus text never change' using errcode = 'P0001';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end
$$;
revoke all on function knowledge.keep_corpus_rows_sealed() from public;
create trigger corpus_chunks_sealed before insert or update or delete on knowledge.corpus_chunks
  for each row execute function knowledge.keep_corpus_rows_sealed();
-- Vectors are added after the seal; only their change or removal is refused.
create trigger corpus_embeddings_sealed before update or delete on knowledge.corpus_embeddings
  for each row execute function knowledge.keep_corpus_rows_sealed();
grant select, insert on knowledge.corpus_chunks to mezq_app;
grant select, insert on knowledge.corpus_embeddings to mezq_app;