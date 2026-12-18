-- Knowledge core (stage E2; decision 0014, KNW-D1..D6 in docs/decisions/knowledge.md): what derives
-- from a document's bytes. Rows of an organization carry its id (row level security; exact vector
-- search). Rows of the platform's regulatory corpus have none: every organization reads them, only
-- the platform scope (no organization) writes them, and their vectors have an HNSW index. A source is
-- named by (source_kind, source_id) without a foreign key: its owner (documents, corpus) removes it
-- here in the transaction that deletes it. Nothing is ever updated: a new extraction replaces.
create schema knowledge;
revoke all on schema knowledge from public;
grant usage on schema knowledge to mezq_app;

-- The canonical text of one source (KNW-D2), with its PDF pages and status. A source without text
-- (`requires_ocr`) has an empty text and, by the chunks' check, no chunks: it is never indexed as if
-- it had text.
create table knowledge.texts (
  source_kind text not null check (source_kind ~ '^[a-z][a-z_]{0,62}$'),
  source_id uuid not null,
  organization_id uuid,
  pipeline_version integer not null check (pipeline_version >= 1),
  format text not null check (format in ('pdf', 'docx', 'txt')),
  -- «Source» in what is embedded (the file or source name); shown only to readers of the source.
  title text not null check (char_length(title) between 1 and 255),
  status text not null check (status in ('complete', 'with_gaps', 'requires_ocr')),
  content text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  -- PDF: [{number, label, start, end}] over the content.
  pages jsonb check (pages is null or jsonb_typeof(pages) = 'array'),
  pages_without_text integer[] not null default '{}',
  created_at timestamptz(3) not null default now(),
  primary key (source_kind, source_id),
  check ((status = 'requires_ocr') = (content = ''))
);
create index texts_organization_idx on knowledge.texts (organization_id);

-- Chunks (KNW-D4): a slice of the text with its anchors; ids derive from (source, pipeline version,
-- ordinal). Full text search in Spanish and English together.
create table knowledge.chunks (
  id uuid primary key,
  source_kind text not null,
  source_id uuid not null,
  organization_id uuid,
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
  foreign key (source_kind, source_id) references knowledge.texts (source_kind, source_id) on delete cascade
);
create index chunks_search_idx on knowledge.chunks using gin (search);
create index chunks_organization_idx on knowledge.chunks (organization_id);

-- A chunk's vector under one embedding profile (an ai profile id, which never changes meaning:
-- AI-D1). The source is repeated here so a filtered vector search needs no join.
create table knowledge.embeddings (
  chunk_id uuid not null references knowledge.chunks (id) on delete cascade,
  profile text not null check (profile ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  source_kind text not null,
  source_id uuid not null,
  organization_id uuid,
  embedding extensions.vector(1024) not null,
  created_at timestamptz(3) not null default now(),
  primary key (chunk_id, profile)
);
create index embeddings_source_idx on knowledge.embeddings (source_kind, source_id);
create index embeddings_organization_idx on knowledge.embeddings (organization_id, profile);
-- Approximate search for the corpus only; an organization's vectors are searched exactly (KNW-D5).
create index embeddings_corpus_hnsw_idx on knowledge.embeddings using hnsw (embedding extensions.vector_cosine_ops) where organization_id is null;

alter table knowledge.texts enable row level security;
alter table knowledge.chunks enable row level security;
alter table knowledge.embeddings enable row level security;

-- Each table: the organization in scope reads and writes its rows; the platform (no organization in
-- scope) reads and writes the corpus; every scope reads the corpus.
create policy texts_tenant on knowledge.texts to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy texts_platform on knowledge.texts to mezq_app
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null)
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null);
create policy texts_corpus_read on knowledge.texts for select to mezq_app using (organization_id is null);

create policy chunks_tenant on knowledge.chunks to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy chunks_platform on knowledge.chunks to mezq_app
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null)
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null);
create policy chunks_corpus_read on knowledge.chunks for select to mezq_app using (organization_id is null);

create policy embeddings_tenant on knowledge.embeddings to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy embeddings_platform on knowledge.embeddings to mezq_app
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null)
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null);
create policy embeddings_corpus_read on knowledge.embeddings for select to mezq_app using (organization_id is null);

-- Rows are written once and removed whole: deleting a text cascades to its chunks and vectors.
grant select, insert, delete on knowledge.texts to mezq_app;
grant select, insert on knowledge.chunks to mezq_app;
grant select, insert on knowledge.embeddings to mezq_app;