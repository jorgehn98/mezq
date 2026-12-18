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

-- Every scope reads the corpus; only the platform's writes it (and removes texts, which cascades).
create policy corpus_texts_read on knowledge.corpus_texts for select to mezq_app using (true);
create policy corpus_texts_write on knowledge.corpus_texts for insert to mezq_app
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy corpus_texts_remove on knowledge.corpus_texts for delete to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy corpus_chunks_read on knowledge.corpus_chunks for select to mezq_app using (true);
create policy corpus_chunks_write on knowledge.corpus_chunks for insert to mezq_app
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy corpus_embeddings_read on knowledge.corpus_embeddings for select to mezq_app using (true);
create policy corpus_embeddings_write on knowledge.corpus_embeddings for insert to mezq_app
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));

grant select, insert, delete on knowledge.corpus_texts to mezq_app;
grant select, insert on knowledge.corpus_chunks to mezq_app;
grant select, insert on knowledge.corpus_embeddings to mezq_app;