-- pgvector for the embeddings of knowledge (decision 0014: 1024 dimensions, exact search in tenant
-- tables, HNSW on the corpus). It goes in Supabase's extensions schema like any other extension; the
-- version is the platform's (0.8.x on the local stack).
create extension if not exists vector with schema extensions;
